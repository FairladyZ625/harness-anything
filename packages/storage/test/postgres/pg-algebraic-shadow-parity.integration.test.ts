// harness-test-tier: integration
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import {
  DOC_CODEC_ID,
  DOC_POLICY_ID,
  type DocEventV1,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  compileDecisionWrite,
  reduceDecisionDocument,
} from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import { compileEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import {
  compileFactArchiveWrite,
  compileFactUnarchiveWrite,
  compileFactWrite,
} from "@harness-anything/kernel/internal/domain/fact-event.ts";
import { deriveRelationId } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import {
  compileRelationCreatedEvent,
  compileRelationReconfirmedEvent,
  compileRelationRetiredEvent,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { sha256Text, stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import {
  actor,
  accepted as decisionAcceptedDraft,
  fact as factDraft,
  proposal as decisionDraft,
  relation as relationDraft,
} from "../store/relation-graph-projection.fixtures.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { executePgDeltaOps } from "../../src/pg/pg-delta-driver.ts";
import {
  materializePgProjectionEvents,
  rebuildPgProjection,
  type PgProjectionScope,
  materializePgProjectionEvent,
  projectionStateDigest,
  rebuildPgProjectionStream,
} from "../../src/pg/pg-task-event-materialize.ts";
import { openInMemoryProjectionDatabase } from "../../src/projection/rebuildable-task-projection-database.ts";
import { applyEvent } from "../../src/projection/rebuildable-task-projection-event-application.ts";
import { canonicalJson } from "../../src/projection/rebuildable-task-projection-sql.ts";
import {
  assertZeroProjectionDiff,
  extractPgCanonicalProjection,
  extractSqliteCanonicalProjection,
  replayInMemoryShadowOracle,
  type CanonicalProjectionTableName,
  type ProjectionDeltaOp,
} from "../../src/projection/index.ts";
import type { PoolClient } from "pg";
import type { ArchivedExecutionV0 } from "@harness-anything/kernel/internal/domain/execution.ts";
import {
  MIGRATION_DOCUMENT_POLICY_ID,
  MIGRATION_IMPORT_SOURCE,
  type MigrationImportEventV1,
} from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import type { PresetSnapshotUpgradeEventV1 } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import type { TaskBootstrapEventV1 } from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { eventAt } from "../store/task-event-store.fixtures.ts";
import type { PgDocumentPointerBuffer } from "../../src/pg/pg-document-pointer-buffer.ts";
import type { PgTaskSnapshotBuffer } from "../../src/pg/pg-task-snapshot-buffer.ts";
import { seedScopeLedger, snapshotAuditTables } from "./pg-rebuild-optimization-parity.fixture.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-algebraic-shadow-parity", () => {
  const SOURCE = { kind: "node", nodeId: "node-real-pg-parity" } as const;

  const PG_SHARED_TABLES: readonly CanonicalProjectionTableName[] = [
    "decisions",
    "dispatchLifecycleGroups",
    "dispatchLifecycleTaskLeases",
    "entities",
    "facts",
    "inboxItems",
    "kbDocuments",
    "leaseIntervals",
    "peerRequests",
    "pinnedEntities",
    "presetSnapshots",
    "relations",
    "runtimeInstallations",
    "squadRuns",
    "taskSnapshots",
  ];

  function makeBlob(body: string) {
    const bytes = Buffer.from(body, "utf8");
    return { sha256: sha256Text(body), size: bytes.byteLength, bytes };
  }

  function buildRealPgGoldenCorpus(): {
    readonly events: readonly PersistedCanonicalEventV1[];
    readonly blobs: ReadonlyMap<string, Uint8Array>;
  } {
    const events: PersistedCanonicalEventV1[] = [];
    const blobs = new Map<string, Uint8Array>();
    let rev = 0;

    const add = (
      event: PersistedCanonicalEventV1,
      extraBlobs: readonly { readonly sha256: string; readonly body: string | Uint8Array }[] = [],
    ) => {
      events.push(event);
      for (const b of extraBlobs) {
        blobs.set(b.sha256, typeof b.body === "string" ? Buffer.from(b.body, "utf8") : Buffer.from(b.body));
      }
    };

    // 1. Complete task lifecycle (task_created -> execution_started -> execution_submitted -> review_recorded -> task_completed)
    const task1 = "task_pg_parity_01";
    for (const raw of lifecycleFixture({
      taskId: task1,
      executionId: "exec_pg_parity_01",
      reviewId: "rev_pg_parity_01",
      complete: true,
    }).events) {
      rev += 1;
      add({
        ...raw,
        workspaceRevision: rev,
        eventId: `ev-pg-${rev}`,
        opId: `op-pg-${rev}`,
      } as PersistedCanonicalEventV1);
    }

    // 2. Active task + pin
    const task2 = "task_pg_parity_02";
    const raw2 = lifecycleFixture({
      taskId: task2,
      executionId: "exec_pg_parity_02",
      reviewId: "rev_pg_parity_02",
      complete: false,
    }).events[0]!;
    rev += 1;
    add({
      ...raw2,
      workspaceRevision: rev,
      eventId: `ev-pg-${rev}`,
      opId: `op-pg-${rev}`,
    } as PersistedCanonicalEventV1);

    rev += 1;
    add(
      compileEntityPinEvent({
        entityRef: `task/${task2}`,
        pinned: true,
        actor,
        source: SOURCE,
        opId: `op-pg-pin-${rev}`,
        eventId: `ev-pg-pin-${rev}`,
        occurredAt: "2026-04-03T00:05:00.000Z",
        workspaceRevision: rev,
      }).event as PersistedCanonicalEventV1,
    );

    // 3. Fact record -> archive -> unarchive
    const factId = "F-PGPRTY01";
    rev += 1;
    const fBase = factDraft(rev);
    const fWrite = compileFactWrite({
      event: {
        ...fBase,
        factId,
        taskId: task2,
        eventId: `ev-pg-f-${rev}`,
        opId: `op-pg-f-${rev}`,
        payload: { ...fBase.payload, statement: "Real PG shadow parity fact" },
      },
    });
    add(fWrite.event as PersistedCanonicalEventV1, fWrite.blobs);

    rev += 1;
    const fArch = compileFactArchiveWrite({
      event: {
        schema: "fact-event/v1",
        eventId: `ev-pg-fa-${rev}`,
        workspaceRevision: rev,
        opId: `op-pg-fa-${rev}`,
        factId,
        type: "fact_archived",
        actor,
        source: SOURCE,
        occurredAt: "2026-04-03T00:06:00.000Z",
        payload: { reason: "pg-parity-archive" },
      },
      retiredDocumentSha256:
        fWrite.event.type === "fact_recorded" ? fWrite.event.payload.factsDocumentClaim.sha256 : "0".repeat(64),
    });
    add(fArch.event as PersistedCanonicalEventV1, fArch.blobs);

    rev += 1;
    const fUnarch = compileFactUnarchiveWrite({
      event: {
        schema: "fact-event/v1",
        eventId: `ev-pg-fu-${rev}`,
        workspaceRevision: rev,
        opId: `op-pg-fu-${rev}`,
        factId,
        type: "fact_unarchived",
        actor,
        source: SOURCE,
        occurredAt: "2026-04-03T00:06:30.000Z",
        payload: { reason: "pg-parity-unarchive" },
      },
      document: {
        factId,
        statement: "Real PG shadow parity fact",
        evidenceSource: "test",
        observedAt: "2026-08-13T00:00:00.000Z",
        confidence: "high",
        state: "standing",
        taskId: task2,
        workspaceRevision: rev,
      },
    });
    add(fUnarch.event as PersistedCanonicalEventV1, fUnarch.blobs);
    const factVersion = rev;

    // 4. Decision propose -> accept
    const decisionId = "dec_PGPRTY01";
    rev += 1;
    const dProp = compileDecisionWrite({
      event: { ...decisionDraft(rev, decisionId), eventId: `ev-pg-dp-${rev}`, opId: `op-pg-dp-${rev}` },
      currentDecision: null,
      currentRelations: [],
      currentDocument: null,
      decisionReviewRequirement: "off",
    });
    add(dProp.event as PersistedCanonicalEventV1, dProp.blobs);

    rev += 1;
    const dAcc = compileDecisionWrite({
      event: { ...decisionAcceptedDraft(rev, decisionId), eventId: `ev-pg-da-${rev}`, opId: `op-pg-da-${rev}` },
      currentDecision: reduceDecisionDocument(null, dProp.event),
      currentRelations: [],
      currentDocument: { blobSha256: dProp.event.payload.decisionDocumentClaim.sha256, body: dProp.body },
      decisionReviewRequirement: "off",
    });
    add(dAcc.event as PersistedCanonicalEventV1, dAcc.blobs);

    // 5. Relation create -> reconfirm -> retire
    const relIdObj = {
      source: `decision/${decisionId}`,
      target: `fact/${factId}`,
      type: "evidenced-by" as const,
      direction: "directed" as const,
    };
    const relationId = deriveRelationId(relIdObj);
    rev += 1;
    add(
      compileRelationCreatedEvent({
        record: {
          relation_id: relationId,
          ...relIdObj,
          origin: "declared",
          rationale: "Real PG parity relation",
          state: "active",
          targetObservedVersion: factVersion,
        },
        actor,
        source: SOURCE,
        opId: `op-pg-rc-${rev}`,
        eventId: `ev-pg-rc-${rev}`,
        occurredAt: "2026-04-03T00:08:00.000Z",
        workspaceRevision: rev,
      }) as PersistedCanonicalEventV1,
    );

    rev += 1;
    add(
      compileRelationReconfirmedEvent({
        relationId,
        priorTargetVersion: factVersion,
        targetObservedVersion: factVersion,
        rationale: "Real PG parity reconfirm",
        actor,
        source: SOURCE,
        opId: `op-pg-rrc-${rev}`,
        workspaceRevision: rev,
        occurredAt: "2026-04-03T00:08:30.000Z",
      }) as PersistedCanonicalEventV1,
    );

    // 6. Doc + Runtime Installation + Inbox + Peer Request + KB Document + Retired People YAML
    const docBlob = makeBlob("# Real PG Shadow Doc\n");
    rev += 1;
    add(
      {
        schema: "doc-event/v1",
        type: "documents_written",
        eventId: `ev-pg-doc-${rev}`,
        opId: `op-pg-doc-${rev}`,
        workspaceRevision: rev,
        occurredAt: "2026-04-03T00:09:00.000Z",
        actor,
        source: SOURCE,
        payload: {
          executionId: null,
          baseLedgerSha: { repoId: "real-pg-parity", sha: "0".repeat(40) },
          changes: [
            {
              path: "notes/real-pg.md",
              policyId: DOC_POLICY_ID,
              baseBlobSha256: null,
              candidate: { sha256: docBlob.sha256, size: docBlob.size, mediaType: "text/markdown" },
              regionProofs: [
                {
                  regionId: "heading/doc",
                  policyId: DOC_POLICY_ID,
                  codecId: DOC_CODEC_ID,
                  baseSha256: sha256Text(""),
                  candidateSha256: docBlob.sha256,
                  insertBytes: docBlob.size,
                },
              ],
            },
          ],
        },
      } as unknown as DocEventV1,
      [{ sha256: docBlob.sha256, body: docBlob.bytes }],
    );

    rev += 1;
    add({
      schema: "agent-runtime-event/v1",
      type: "runtime_installation_observed",
      eventId: `ev-pg-rti-${rev}`,
      opId: `op-pg-rti-${rev}`,
      workspaceRevision: rev,
      occurredAt: "2026-04-03T00:10:00.000Z",
      actor,
      source: SOURCE,
      payload: {
        installationId: "inst_real_pg_1",
        agentId: "neon",
        provider: "antigravity",
        version: "2.0.0",
        status: "ready",
        observedAt: "2026-04-03T00:10:00.000Z",
        capabilities: ["coding"],
      },
    } as unknown as PersistedCanonicalEventV1);

    rev += 1;
    add({
      schema: "agent-runtime-event/v1",
      type: "inbox_item_enqueued",
      eventId: `ev-pg-inb-${rev}`,
      opId: `op-pg-inb-${rev}`,
      workspaceRevision: rev,
      occurredAt: "2026-04-03T00:11:00.000Z",
      actor,
      source: SOURCE,
      payload: {
        inboxId: "inbox_real_pg",
        itemId: "item_pg_1",
        source: "timer_fired",
        sourceRef: `task/${task2}`,
        sourceEpoch: 1,
        dedupeKey: "dedupe-real-pg-1",
        admission: "dispatchable",
        consumerKind: "unattended_dispatch",
        taskId: task2,
        agentId: "neon",
        summary: "Real PG inbox item",
        enqueuedAt: "2026-04-03T00:11:00.000Z",
      },
    } as unknown as PersistedCanonicalEventV1);

    rev += 1;
    add({
      schema: "peer-request-event/v1",
      type: "peer_request_opened",
      eventId: `ev-pg-prq-${rev}`,
      opId: `op-pg-prq-${rev}`,
      workspaceRevision: rev,
      occurredAt: "2026-04-03T00:12:00.000Z",
      actor,
      source: SOURCE,
      payload: {
        requestRevision: 1,
        request: {
          requestId: "prq_real_pg_1",
          from: { personId: actor.principal.personId, nodeId: "node-real-pg-parity" },
          to: { personId: "person_peer" },
          kind: "question",
          summary: "Real PG peer request",
          structuredBody: { claim: "zero-diff parity", requestedAction: "verify" },
          attachments: [],
        },
      },
    } as unknown as PersistedCanonicalEventV1);

    const kbBlob = makeBlob("# Real PG KB\nVerified under FORCE RLS.\n");
    rev += 1;
    add(
      {
        schema: "kb-document-event/v1",
        type: "kb_document_upserted",
        eventId: `ev-pg-kb-${rev}`,
        opId: `op-pg-kb-${rev}`,
        workspaceRevision: rev,
        occurredAt: "2026-04-03T00:13:00.000Z",
        actor,
        source: SOURCE,
        payload: {
          docId: "kb_real_pg_1",
          documentRevision: 1,
          manifest: {
            schema: "kb-document-manifest/v1",
            title: "Real PG Parity",
            aliases: ["pg-rls-parity"],
            summary: "FORCE RLS parity check",
            domain: "storage",
            status: "active",
            tags: ["pg", "sqlite"],
            allowedReaders: ["person_test"],
          },
          source: { sha256: kbBlob.sha256, size: kbBlob.size, mediaType: "text/markdown", filename: "real-pg.md" },
          view: {
            sha256: kbBlob.sha256,
            size: kbBlob.size,
            mediaType: "text/markdown",
            lineCount: 2,
            outline: [{ level: 1, title: "Real PG KB", line: 1 }],
          },
          assets: [],
        },
      } as unknown as PersistedCanonicalEventV1,
      [{ sha256: kbBlob.sha256, body: kbBlob.bytes }],
    );

    const peopleBlob = makeBlob("schema: harness-people/v1\npeople: []\nroles: []\n");
    rev += 1;
    add(
      {
        schema: "people-event/v1",
        type: "people_changed",
        eventId: `ev-pg-ppl-${rev}`,
        opId: `op-pg-ppl-${rev}`,
        workspaceRevision: rev,
        occurredAt: "2026-04-03T00:14:00.000Z",
        actor,
        source: SOURCE,
        payload: {
          action: "audit",
          targetPersonId: null,
          roster: { schema: "harness-people/v1", people: [], roles: [] },
          peopleDocumentClaim: {
            path: "people.yaml",
            sha256: peopleBlob.sha256,
            size: peopleBlob.size,
            mediaType: "application/yaml",
            policyId: "people-registry/v1",
          },
          baseDocumentSha256: null,
        },
      } as unknown as PersistedCanonicalEventV1,
      [{ sha256: peopleBlob.sha256, body: peopleBlob.bytes }],
    );

    rev += 1;
    add(
      compileRelationRetiredEvent({
        relationId,
        reason: "done",
        actor,
        source: SOURCE,
        opId: `op-pg-rr-${rev}`,
        eventId: `ev-pg-rr-${rev}`,
        occurredAt: "2026-04-03T00:15:00.000Z",
        workspaceRevision: rev,
      }) as PersistedCanonicalEventV1,
    );

    return { events, blobs };
  }

  test("Real PostgreSQL (FORCE RLS) vs Real SQLite vs InMemory algebraic projector: 100.0000% zero-diff parity and CAS fencing", async () => {
    const fixture = await pgRuntimeFixture();
    const incScope: PgProjectionScope = {
      tenantId: "tenant-real-parity",
      projectId: "project-inc",
      policyEpoch: 1,
      readers: [],
    };
    const rebScope: PgProjectionScope = {
      tenantId: "tenant-real-parity",
      projectId: "project-reb",
      policyEpoch: 1,
      readers: [],
    };
    const otherTenantScope: PgProjectionScope = {
      tenantId: "tenant-other-isolated",
      projectId: "project-inc",
      policyEpoch: 1,
      readers: [],
    };

    const { events, blobs } = buildRealPgGoldenCorpus();
    const readBlob = (sha: string) => blobs.get(sha) ?? null;
    const lastRev = events.at(-1)!.workspaceRevision;

    // 1. Replay on real SQLite
    const sqliteDb = openInMemoryProjectionDatabase();
    try {
      for (const event of events) {
        applyEvent(sqliteDb, event, canonicalJson(event), readBlob);
      }
      const sqliteSnap = extractSqliteCanonicalProjection(sqliteDb);

      // 2. Replay on pure InMemory algebraic oracle
      const memOracle = replayInMemoryShadowOracle(events, readBlob, { documentProofMode: "strict" });
      assertZeroProjectionDiff(sqliteSnap, memOracle.snapshot, "RealPGTest(SQLite vs InMemory)");

      // 3. Seed blobs & materialize on real PostgreSQL (incremental under FORCE RLS)
      const pgIncSnap = await withPostgresTransaction(
        fixture.pool,
        async (client) => {
          for (const [sha, bytes] of blobs.entries()) {
            await client.query(
              `INSERT INTO ha_content_blobs(tenant_id, project_id, sha256, size, body, readers, policy_epoch)
               VALUES ($1, $2, $3, $4, $5, $6::text[], $7) ON CONFLICT DO NOTHING`,
              [
                incScope.tenantId,
                incScope.projectId,
                sha,
                bytes.byteLength,
                Buffer.from(bytes),
                incScope.readers,
                incScope.policyEpoch,
              ],
            );
          }
          await materializePgProjectionEvents(client, incScope, { revision: lastRev, events });
          return extractPgCanonicalProjection(client, incScope);
        },
        incScope,
      );

      // 4. Cold streaming rebuild on real PostgreSQL
      const pgRebSnap = await withPostgresTransaction(
        fixture.pool,
        async (client) => {
          for (const [sha, bytes] of blobs.entries()) {
            await client.query(
              `INSERT INTO ha_content_blobs(tenant_id, project_id, sha256, size, body, readers, policy_epoch)
               VALUES ($1, $2, $3, $4, $5, $6::text[], $7) ON CONFLICT DO NOTHING`,
              [
                rebScope.tenantId,
                rebScope.projectId,
                sha,
                bytes.byteLength,
                Buffer.from(bytes),
                rebScope.readers,
                rebScope.policyEpoch,
              ],
            );
          }
          await rebuildPgProjection(client, rebScope, {
            events,
            sourceRevision: lastRev,
            readContentBlob: async (sha) => blobs.get(sha) ?? null,
          });
          return extractPgCanonicalProjection(client, rebScope);
        },
        rebScope,
      );

      // 5. Assert 100.0000% zero-diff parity across ALL THREE engines & BOTH PG modes!
      assertZeroProjectionDiff(pgIncSnap, pgRebSnap, "RealPG(incremental vs rebuild)", PG_SHARED_TABLES);
      const digest = assertZeroProjectionDiff(sqliteSnap, pgIncSnap, "RealPG(SQLite vs PostgreSQL)", PG_SHARED_TABLES);
      assert.ok(digest.projectionStateDigest.startsWith("sha256:"));
      assert.equal(digest.tableCounts.taskSnapshots, 2);
      assert.equal(digest.tableCounts.facts, 1);
      assert.equal(digest.tableCounts.decisions, 1);
      assert.equal(digest.tableCounts.pinnedEntities, 1);
      assert.equal(digest.tableCounts.inboxItems, 1);
      assert.equal(digest.tableCounts.peerRequests, 1);
      assert.equal(digest.tableCounts.kbDocuments, 1);

      // 6. Verify FORCE ROW LEVEL SECURITY isolation (another tenant sees 0 rows!)
      const isolatedSnap = await withPostgresTransaction(
        fixture.pool,
        async (client) => extractPgCanonicalProjection(client, incScope),
        otherTenantScope,
      );
      assert.equal(Object.keys(isolatedSnap.taskSnapshots).length, 0, "FORCE RLS must hide cross-tenant taskSnapshots");
      assert.equal(Object.keys(isolatedSnap.facts).length, 0, "FORCE RLS must hide cross-tenant facts");
      assert.equal(Object.keys(isolatedSnap.decisions).length, 0, "FORCE RLS must hide cross-tenant decisions");

      // 7. Verify negative RevisionGuard (`exact` CAS with stale expectedRevision) on real PostgreSQL!
      const staleCasOp: ProjectionDeltaOp = {
        op: "UpsertVersionedRow",
        table: "task_snapshot",
        key: "task_pg_parity_01",
        workspaceRevision: lastRev + 1,
        guard: { mode: "exact", expectedRevision: 1 },
        row: {
          taskId: "task_pg_parity_01",
          workspaceRevision: lastRev + 1,
          snapshot: (pgIncSnap.taskSnapshots.task_pg_parity_01 as { readonly snapshot: never }).snapshot,
          rawLease: null,
          status: "active",
          packagePath: null,
          generation: "v1",
          createdAt: "2026-04-03T00:00:00.000Z",
          completedAt: null,
          updatedAt: "2026-04-03T00:20:00.000Z",
          completed: false,
          latestSubmissionCommitSha: null,
          isInitialization: false,
        },
      };
      const casResult = await withPostgresTransaction(
        fixture.pool,
        async (client) => executePgDeltaOps(client, incScope, [staleCasOp]),
        incScope,
      );
      assert.equal(casResult.applied, 0, "stale exact expectedRevision CAS must be rejected by real PG");
      assert.equal(casResult.skippedByGuard, 1);
    } finally {
      sqliteDb.close();
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-rebuild-track-b", () => {
  const owner = { principal: { personId: "person-owner" }, executor: null } as const;

  /** Full lifecycle: documents rewritten many times, active <-> history moves, task state changes,
   * pin/unpin, preset_snapshot_upgraded, and migration-imported task + execution. */
  function trackBScenario() {
    const events: PersistedCanonicalEventV1[] = [],
      blobs = new Map<string, Uint8Array>();
    let rev = 0;
    const stamp = (tag: string) => {
      rev++;
      return {
        workspaceRevision: rev,
        eventId: `evt-${tag}-${rev}`,
        opId: `op-${tag}-${rev}`,
        occurredAt: `2026-12-01T00:${String(Math.floor(rev / 60)).padStart(2, "0")}:${String(rev % 60).padStart(2, "0")}.000Z`,
      };
    };
    const blob = (body: string) => {
      const bytes = Buffer.from(body, "utf8"),
        sha256 = sha256Text(body);
      blobs.set(sha256, bytes);
      return { sha256, size: bytes.byteLength };
    };
    const push = (bundle: {
      readonly event: PersistedCanonicalEventV1;
      readonly blobs?: readonly { readonly sha256: string; readonly body: string | Uint8Array }[];
    }) => {
      events.push(bundle.event);
      for (const entry of bundle.blobs ?? [])
        blobs.set(
          entry.sha256,
          typeof entry.body === "string" ? Buffer.from(entry.body, "utf8") : Buffer.from(entry.body),
        );
    };

    // 1. Task lifecycle (create -> start -> renew -> submit -> review -> consent -> complete) with many doc rewrites.
    const lifecycle = lifecycleFixture({ taskId: "task_trackb_main", executionId: "exec_trackb_main" }).events,
      restamp = (raw: PersistedCanonicalEventV1, tag: string) => ({
        ...raw,
        ...stamp(tag),
        occurredAt: raw.occurredAt,
      });
    push({ event: restamp(lifecycle[0]!, "create") });
    const packageDir = `tasks/task_trackb_main-fixture`;
    let notesSha: string | null = null;
    const writeDoc = (path: string, body: string, base: string | null) => {
      const content = blob(body),
        event: DocEventV1 = {
          schema: "doc-event/v1",
          type: "documents_written",
          ...stamp("doc"),
          actor,
          source: "local",
          payload: {
            executionId: null,
            baseLedgerSha: `sha256:${"0".repeat(64)}` as never,
            changes: [
              {
                path: path as never,
                baseBlobSha256: base,
                candidate: { ...content, mediaType: "text/markdown" },
                policyId: DOC_POLICY_ID,
                regionProofs: [],
              },
            ],
          },
        };
      push({ event });
      return content.sha256;
    };
    for (let version = 1; version <= 6; version++)
      notesSha = writeDoc(`${packageDir}/artifacts/notes.md`, `# Notes v${version}\n`, notesSha);
    writeDoc(`${packageDir}/plan.md`, "# Plan\n", null);
    for (const raw of lifecycle.slice(1)) push({ event: restamp(raw, "life") });
    // Done task: a later doc edit refreshes package revisions.
    writeDoc(`${packageDir}/artifacts/notes.md`, "# Notes after done\n", notesSha);

    // 2. Pin / unpin / pin.
    for (const pinned of [true, false, true])
      push(
        compileEntityPinEvent({
          entityRef: "task/task_trackb_main",
          pinned,
          ...stamp("pin"),
          actor: owner,
          source: "local",
        }),
      );

    // 3. Fact held by a task, archived (stays active), then hold retired (moves to history), many rewrites of a doc.
    const holder = lifecycleFixture({ taskId: "task_trackb_holder", executionId: "exec_trackb_holder" }).events[0]!;
    push({ event: restamp(holder, "holder") });
    const factBase = factDraft(rev + 1),
      factRec = compileFactWrite({
        event: {
          ...factBase,
          ...stamp("fact"),
          factId: "F-0000B001",
          payload: { ...factBase.payload, statement: "Track B fact" },
        },
      });
    push(factRec);
    const { strength: _s, ...holdRecord } = relationDraft({
        source: "task/task_trackb_holder",
        target: "fact/F-0000B001",
        type: "evidences",
      }),
      holdCreated = compileRelationCreatedEvent({
        ...stamp("rel"),
        actor,
        source: "local",
        record: { ...holdRecord, targetObservedVersion: null },
      });
    push({ event: holdCreated });
    push(
      compileFactArchiveWrite({
        event: {
          ...factDraft(rev + 1),
          ...stamp("archive"),
          factId: "F-0000B001",
          type: "fact_archived",
          payload: { ...factBase.payload, statement: "Track B fact", archiveReason: "track b" },
        },
        retiredDocumentSha256: factRec.event.payload.factsDocumentClaim!.sha256,
      }),
    );
    push({
      event: compileRelationRetiredEvent({
        ...stamp("retire"),
        actor,
        source: "local",
        relationId: holdRecord.relation_id,
        reason: "release hold",
      }),
    });

    // 4. Bootstrap + preset_snapshot_upgraded.
    const snapshotBlob = (profile: Record<string, unknown>) => {
      const base = { schema: "preset-snapshot/v1", identity: { id: "standard-task", version: "1" }, profile },
        digest = `sha256:${sha256Text(stableStringify(base))}` as const,
        body = `${stableStringify({ ...base, digest })}\n`,
        content = blob(body);
      return { digest, claim: { digest, ...content, mediaType: "application/json" as const } };
    };
    const snapV1 = snapshotBlob({ id: "baseline", completionGateIds: [] }),
      snapV2 = snapshotBlob({ id: "baseline", completionGateIds: ["ci"] }),
      contract = (digest: string) => {
        const content = blob(
          `${stableStringify({ schema: "task-contract/v1", taskId: "task_trackb_boot", presetSnapshotDigest: digest })}\n`,
        );
        return {
          path: "tasks/task_trackb_boot-boot/task-contract.json",
          ...content,
          mediaType: "application/json" as const,
          owner: "machine" as const,
          policyId: "typed-machine-writer/v1" as const,
        };
      },
      bootTask = {
        schema: "task/v2" as const,
        contractVersion: 1 as const,
        taskId: "task_trackb_boot",
        title: "Boot",
        taskClass: "standard" as const,
        status: "active" as const,
        currentNode: "implementation" as const,
        iteration: 0,
        graph: REPLAY_TASK_GRAPH,
        completionGateIds: [],
        presetSnapshotDigest: snapV1.digest,
        createdBy: owner,
        packageDisposition: "active" as const,
        pinned: false,
        supersededBy: null,
        metadata: {
          fromLegacyId: null,
          idempotencyKey: null,
          moduleKey: null,
          parentTaskId: null,
          presetId: "standard-task",
          profileId: "baseline",
          riskTier: null,
          slug: "boot",
          surfaces: [],
          urgency: null,
          verticalId: "software/coding",
          workKind: null,
        },
      };
    const boot: TaskBootstrapEventV1 = {
      schema: "task-bootstrap-event/v1",
      ...stamp("boot"),
      taskId: bootTask.taskId,
      type: "task_bootstrapped",
      actor: owner,
      source: "local",
      payload: { task: bootTask, presetSnapshotClaim: snapV1.claim, initialDocumentClaims: [contract(snapV1.digest)] },
    };
    push({ event: boot });
    const upgrade: PresetSnapshotUpgradeEventV1 = {
      schema: "preset-snapshot-upgrade-event/v1",
      ...stamp("upgrade"),
      taskId: bootTask.taskId,
      type: "preset_snapshot_upgraded",
      actor: owner,
      source: "local",
      payload: {
        previousDigest: snapV1.digest,
        task: { ...bootTask, completionGateIds: ["ci"], presetSnapshotDigest: snapV2.digest },
        presetSnapshotClaim: snapV2.claim,
        taskContractClaim: contract(snapV2.digest),
      },
    };
    push({ event: upgrade });

    // 5. Migration import: task + execution.
    const migratedId = "task_trackb_migrated",
      indexBody = "# Migrated\n",
      indexBlob = blob(indexBody),
      migratedTask: MigrationImportEventV1 = {
        schema: "migration-import-event/v1",
        ...stamp("mig-task"),
        type: "entity_migrated",
        actor: owner,
        source: MIGRATION_IMPORT_SOURCE,
        payload: {
          migratedFrom: "legacy-trackb",
          generation: "v0",
          entity: {
            kind: "task",
            provenance: "imported_snapshot",
            task: { ...bootTask, taskId: migratedId, title: "Migrated", pinned: true, metadata: undefined } as never,
            originalStatus: "active",
            packagePath: `tasks/${migratedId}-legacy`,
            documentClaim: {
              path: `tasks/${migratedId}-legacy/INDEX.md`,
              ...indexBlob,
              mediaType: "text/markdown",
              policyId: MIGRATION_DOCUMENT_POLICY_ID,
            },
          },
        },
      };
    push({ event: migratedTask });
    const execStamp = stamp("mig-exec"),
      execution: ArchivedExecutionV0 = {
        schema: "archived-execution/v1",
        generation: "v0",
        migratedFrom: "legacy-exec-trackb",
        executionId: "exec_trackb_legacy",
        taskId: migratedId,
        nodeId: "implementation",
        iteration: 1,
        state: "accepted",
        actor: owner,
        claimedAt: execStamp.occurredAt,
        submittedAt: execStamp.occurredAt,
        closedAt: execStamp.occurredAt,
        sessionBindings: [],
        outputs: [],
        submission: null,
        archivedSubmission: {
          completionClaim: "legacy",
          deliverables: [],
          verificationNotes: [],
          knownGaps: [],
          residualRisks: [],
          evidenceRefs: [],
        },
      } as unknown as ArchivedExecutionV0,
      execBody = JSON.stringify(execution),
      execBlob = blob(execBody);
    push({
      event: {
        schema: "migration-import-event/v1",
        ...execStamp,
        type: "entity_migrated",
        actor: owner,
        source: MIGRATION_IMPORT_SOURCE,
        payload: {
          migratedFrom: "legacy-exec-trackb",
          generation: "v0",
          entity: {
            kind: "execution",
            execution,
            documentClaim: {
              path: `tasks/${migratedId}-legacy/executions/exec_trackb_legacy.md`,
              ...execBlob,
              mediaType: "application/json",
              policyId: MIGRATION_DOCUMENT_POLICY_ID,
            },
          },
        },
      } satisfies MigrationImportEventV1,
    });
    return { events, blobs };
  }

  test("Track B: buffered rebuild matches live materialization row for row with one final write per row", async () => {
    const fixture = await pgRuntimeFixture(),
      { events, blobs } = trackBScenario(),
      repoId = "track-b",
      head = events.at(-1)!.workspaceRevision,
      liveScope = { tenantId: "trackb-live", projectId: "p", policyEpoch: 0, readers: [] as readonly string[] },
      bufferedScope = { tenantId: "trackb-buffered", projectId: "p", policyEpoch: 0, readers: [] as readonly string[] },
      overflowScope = { tenantId: "trackb-overflow", projectId: "p", policyEpoch: 0, readers: [] as readonly string[] };
    try {
      let live!: Awaited<ReturnType<typeof snapshotAuditTables>>;
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await seedScopeLedger(client, liveScope, repoId, events, blobs);
          for (const event of events)
            await materializePgProjectionEvent(client, liveScope, {
              event,
              sourceRevision: event.workspaceRevision,
              sourceHeadRevision: head,
              readContentBlob: (sha) => blobs.get(sha) ?? null,
            });
          live = await snapshotAuditTables(client, liveScope);
        },
        liveScope,
      );
      assert.ok(live.tables.ha_task_snapshots!.length >= 4, "scenario produces several task rows");

      // Buffered rebuild with statement counters.
      let buffered!: Awaited<ReturnType<typeof snapshotAuditTables>>;
      const counters = { taskWrites: 0, taskReads: [] as string[], singleBlobReads: 0, blobBatches: [] as number[] };
      let replaying = true;
      let flushed!: { documents: PgDocumentPointerBuffer; taskSnapshots: PgTaskSnapshotBuffer };
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await seedScopeLedger(client, bufferedScope, repoId, events, blobs);
          const raw = client.query.bind(client);
          client.query = ((sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string") {
              if (/INSERT INTO ha_task_snapshots|UPDATE ha_task_snapshots/u.test(sql)) counters.taskWrites++;
              if (replaying && /SELECT[\s\S]*FROM ha_task_snapshots/u.test(sql) && !sql.includes("ORDER BY task_id"))
                counters.taskReads.push(`${sql.replace(/\s+/gu, " ").trim()}\n${new Error().stack}`);
            }
            return (raw as (...args: unknown[]) => unknown)(sql, ...rest);
          }) as PoolClient["query"];
          try {
            async function* batches() {
              yield { events };
            }
            await rebuildPgProjectionStream(client, bufferedScope, {
              batches: batches(),
              sourceRevision: head,
              readContentBlob: (sha) => {
                counters.singleBlobReads++;
                return blobs.get(sha) ?? null;
              },
              readContentBlobs: async (shas) => {
                counters.blobBatches.push(shas.length);
                return new Map(shas.flatMap((sha) => (blobs.has(sha) ? [[sha, blobs.get(sha)!] as const] : [])));
              },
              onBuffersFlushed: (buffers) => {
                flushed = buffers;
                replaying = false;
              },
            });
          } finally {
            client.query = raw as PoolClient["query"];
          }
          buffered = await snapshotAuditTables(client, bufferedScope);
          const taskRows = buffered.tables.ha_task_snapshots as readonly {
              readonly snapshot: Parameters<typeof projectionStateDigest>[0][number];
            }[],
            meta = await client.query<{ readonly state_digest: string }>(
              `SELECT state_digest FROM ha_projection_meta
               WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'`,
              [bufferedScope.tenantId, bufferedScope.projectId, bufferedScope.policyEpoch],
            );
          assert.equal(meta.rows[0]?.state_digest, projectionStateDigest(taskRows.map(({ snapshot }) => snapshot)));
        },
        bufferedScope,
      );
      assert.deepEqual(buffered, live, "buffered rebuild must match live materialization bit-for-bit");

      const taskRows = live.tables.ha_task_snapshots!.length,
        documentRows = live.tables.ha_projection_values!.filter((row) =>
          ["document", "document-history"].includes((row as { model: string }).model),
        ).length;
      assert.deepEqual(
        counters.taskReads,
        [],
        `replay reads task snapshots from the buffer, never from PostgreSQL: ${JSON.stringify(counters.taskReads)}`,
      );
      assert.equal(flushed.taskSnapshots.rowsWritten, taskRows, "each final task row is written exactly once");
      assert.equal(counters.taskWrites, Math.ceil(taskRows / 100), "task rows are flushed in 100-row INSERT batches");
      const stats = flushed.documents.statistics;
      assert.equal(stats.rowsWritten, documentRows, "each surviving document row is written exactly once");
      assert.ok(
        stats.largestBatchRows > 1 && stats.largestBatchRows <= 100,
        `batched document INSERT (${stats.largestBatchRows})`,
      );
      assert.ok(counters.blobBatches.length > 0 && counters.blobBatches.length === stats.blobBatchReads);
      assert.ok(Math.max(...counters.blobBatches) > 1, "document bodies are fetched in batches");
      assert.ok(
        counters.blobBatches.length < documentRows,
        `fewer blob reads (${counters.blobBatches.length}) than document rows (${documentRows})`,
      );

      // Tiny caps force mid-rebuild flushes and read-through from PostgreSQL.
      let overflow!: Awaited<ReturnType<typeof snapshotAuditTables>>;
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await seedScopeLedger(client, overflowScope, repoId, events, blobs);
          async function* batches() {
            yield { events };
          }
          await rebuildPgProjectionStream(client, overflowScope, {
            batches: batches(),
            sourceRevision: head,
            readContentBlob: (sha) => blobs.get(sha) ?? null,
            valueBufferMaxEntries: 2,
            taskSnapshotBufferMaxEntries: 1,
            documentBufferMaxEntries: 1,
          });
          overflow = await snapshotAuditTables(client, overflowScope);
        },
        overflowScope,
      );
      assert.deepEqual(overflow, live, "repeated mid-rebuild flushes must match live materialization bit-for-bit");
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("Track B: replay without relations skips relation-neighborhood reads and clears dirty marks", async () => {
    const fixture = await pgRuntimeFixture(),
      events = Array.from({ length: 2_000 }, (_, index) => eventAt(index + 1)),
      blobs = new Map<string, Uint8Array>(),
      scope = { tenantId: "trackb-no-relations", projectId: "p", policyEpoch: 0, readers: [] as readonly string[] };
    try {
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await seedScopeLedger(client, scope, "track-b-no-relations", events, blobs);
          const raw = client.query.bind(client);
          let replaying = true,
            incidentRelationReads = 0,
            setBasedFreshnessReads = 0;
          const selectCounts = new Map<string, { count: number; rows: number; planRowsRead: number }>();
          client.query = (async (sql: unknown, ...rest: unknown[]) => {
            const result = await (raw as (...args: unknown[]) => Promise<{ readonly rows?: readonly unknown[] }>)(
              sql,
              ...rest,
            );
            const queryText =
              typeof sql === "string"
                ? sql
                : typeof sql === "object" && sql !== null && "text" in sql && typeof sql.text === "string"
                  ? sql.text
                  : null;
            if (replaying && queryText !== null) {
              if (
                queryText.includes(
                  "SELECT relation_id,source_ref,target_ref,relation_type,relation_state FROM ha_relations",
                )
              )
                incidentRelationReads++;
              if (queryText.includes("SELECT DISTINCT ON (relation_id)")) setBasedFreshnessReads++;
              if (/^\s*(?:SELECT|WITH)\b/iu.test(queryText)) {
                const normalized = queryText.replace(/\s+/gu, " ").trim(),
                  explainSql = `EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${queryText}`,
                  explainQuery = typeof sql === "string" ? [explainSql, ...rest] : [{ ...sql, text: explainSql }],
                  planResult = await (raw as (...args: unknown[]) => Promise<{ readonly rows?: readonly unknown[] }>)(
                    ...explainQuery,
                  ),
                  planRoot = ((
                    planResult.rows?.[0] as { readonly "QUERY PLAN"?: readonly { readonly Plan: unknown }[] }
                  )?.["QUERY PLAN"]?.[0]?.Plan ?? {}) as Record<string, unknown>,
                  visit = (plan: Record<string, unknown>): number => {
                    const nodeType = typeof plan["Node Type"] === "string" ? plan["Node Type"] : "",
                      own = /Scan$/u.test(nodeType)
                        ? ((Number(plan["Actual Rows"]) || 0) +
                            (Number(plan["Rows Removed by Filter"]) || 0) +
                            (Number(plan["Rows Removed by Index Recheck"]) || 0)) *
                          (Number(plan["Actual Loops"]) || 1)
                        : 0,
                      children = Array.isArray(plan.Plans) ? (plan.Plans as Record<string, unknown>[]) : [];
                    return own + children.reduce((total, child) => total + visit(child), 0);
                  },
                  planRowsRead = visit(planRoot),
                  previous = selectCounts.get(normalized) ?? { count: 0, rows: 0, planRowsRead: 0 };
                selectCounts.set(normalized, {
                  count: previous.count + 1,
                  rows: previous.rows + (result.rows?.length ?? 0),
                  planRowsRead: previous.planRowsRead + planRowsRead,
                });
              }
            }
            return result;
          }) as PoolClient["query"];
          try {
            await client.query("ANALYZE");
            const runReplay = async () => {
              const sourceRows = await client.query<{
                  readonly event_json: string;
                  readonly readers: readonly string[];
                }>(
                  "SELECT event_json,readers FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ORDER BY revision",
                  [scope.tenantId, scope.projectId, "track-b-no-relations"],
                ),
                sourceEvents = sourceRows.rows.map(
                  ({ event_json }) => JSON.parse(event_json) as PersistedCanonicalEventV1,
                ),
                readersByOpId = new Map(sourceRows.rows.map((row, index) => [sourceEvents[index]!.opId, row.readers]));
              await rebuildPgProjection(client, scope, {
                events: sourceEvents,
                sourceRevision: sourceEvents.at(-1)!.workspaceRevision,
                readEventReaders: (event) => readersByOpId.get(event.opId) ?? [],
                readContentBlob: async () => null,
              });
            };
            await runReplay();
            const firstReplayCounts = [...selectCounts];
            selectCounts.clear();
            incidentRelationReads = 0;
            setBasedFreshnessReads = 0;
            await runReplay();
            console.info(
              "TRACK_B_REPLAY_SELECTS",
              JSON.stringify({ firstReplayCounts, secondReplayCounts: [...selectCounts] }),
            );
          } finally {
            replaying = false;
            client.query = raw as PoolClient["query"];
          }
          const snapshots = await client.query<{ readonly count: string }>(
              "SELECT count(*)::text AS count FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
              [scope.tenantId, scope.projectId, scope.policyEpoch],
            ),
            dirty = await client.query<{ readonly count: string }>(
              "SELECT count(*)::text AS count FROM ha_relation_freshness_dirty WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
              [scope.tenantId, scope.projectId, scope.policyEpoch],
            );
          assert.equal(incidentRelationReads, 1);
          assert.equal(setBasedFreshnessReads, 0);
          assert.equal(snapshots.rows[0]?.count, String(events.length));
          assert.equal(dirty.rows[0]?.count, "0");
          console.info(
            "TRACK_B_RELATION_FREE_SELECTS",
            JSON.stringify(
              [...selectCounts]
                .filter(([, counts]) => counts.planRowsRead > 0)
                .sort((left, right) => right[1].planRowsRead - left[1].planRowsRead),
            ),
          );
        },
        scope,
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("Track B: a superseded document version with a missing blob still fails the rebuild", async () => {
    const fixture = await pgRuntimeFixture(),
      { events, blobs } = trackBScenario(),
      scope = { tenantId: "trackb-missing", projectId: "p", policyEpoch: 0, readers: [] as readonly string[] },
      firstNotes = events.find((event) => event.schema === "doc-event/v1")! as DocEventV1,
      missing = firstNotes.payload.changes[0]!.candidate!.sha256;
    try {
      await assert.rejects(
        withPostgresTransaction(
          fixture.adminPool,
          async (client) => {
            await seedScopeLedger(client, scope, "track-b", events, blobs);
            async function* batches() {
              yield { events };
            }
            await rebuildPgProjectionStream(client, scope, {
              batches: batches(),
              sourceRevision: events.at(-1)!.workspaceRevision,
              readContentBlob: (sha) => (sha === missing ? null : (blobs.get(sha) ?? null)),
            });
          },
          scope,
        ),
        new RegExp(`projection document blob ${missing} is unavailable`),
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-projection-rebuild-read-cost", () => {
  const SOURCE_EVENTS_SQL =
      "SELECT event_json,readers FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ORDER BY revision",
    TASK_SNAPSHOT_SCAN_SQL =
      "SELECT snapshot FROM ha_task_snapshots WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 ORDER BY task_id";

  test("PostgreSQL full replays do not rescan the source events for summary readiness", async () => {
    const fixture = await pgRuntimeFixture();
    const repoId = "projection-rebuild-read-cost",
      scope = { tenantId: "projection-rebuild-read-cost", projectId: "p", policyEpoch: 0, readers: [] },
      backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
    try {
      const bundles = Array.from({ length: 2_000 }, (_, index) => {
        const event = eventAt(index + 1);
        return { event, plan: taskLifecycleWritePlan(event), blobs: [] };
      });
      await backend.eventStore.append({ ...bundles.at(-1)!, preceding: bundles.slice(0, -1) }, 0, {
        repoId,
        holderId: "projection-rebuild-read-cost",
        epoch: 1,
      });
      await fixture.adminPool.query("ANALYZE");

      for (let replay = 0; replay < 3; replay++) {
        await withPostgresTransaction(
          fixture.pool,
          async (client) => {
            const raw = client.query.bind(client),
              reads = new Map<string, number>(),
              statements: string[] = [];
            client.query = (async (sql: unknown, ...rest: unknown[]) => {
              const result = await (raw as (...args: unknown[]) => Promise<{ readonly rows?: readonly unknown[] }>)(
                  sql,
                  ...rest,
                ),
                query = typeof sql === "string" ? sql : (sql as { readonly text?: string }).text;
              if (query !== undefined) statements.push(query.replace(/\s+/gu, " ").trim());
              if (query !== undefined && /^\s*(?:SELECT|WITH)\b/iu.test(query)) {
                const explainSql = `EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${query}`,
                  explain = typeof sql === "string" ? [explainSql, ...rest] : [{ ...sql, text: explainSql }],
                  plan = (
                    await (raw as (...args: unknown[]) => Promise<{ readonly rows?: readonly any[] }>)(...explain)
                  ).rows![0]!["QUERY PLAN"][0].Plan,
                  scanRows = (node: Record<string, any>): number => {
                    const own = /Scan$/u.test(node["Node Type"] ?? "")
                      ? ((node["Actual Rows"] ?? 0) +
                          (node["Rows Removed by Filter"] ?? 0) +
                          (node["Rows Removed by Index Recheck"] ?? 0)) *
                        (node["Actual Loops"] ?? 1)
                      : 0;
                    return (
                      own +
                      (node.Plans ?? []).reduce(
                        (total: number, child: Record<string, any>) => total + scanRows(child),
                        0,
                      )
                    );
                  };
                const key = query.replace(/\s+/gu, " ").trim();
                reads.set(key, (reads.get(key) ?? 0) + scanRows(plan));
              }
              return result;
            }) as typeof client.query;
            try {
              const source = await client.query<{ readonly event_json: string; readonly readers: readonly string[] }>(
                  SOURCE_EVENTS_SQL,
                  [scope.tenantId, scope.projectId, repoId],
                ),
                events = source.rows.map(({ event_json }) => JSON.parse(event_json) as PersistedCanonicalEventV1),
                replayEvents = replay === 2 ? events.slice(0, -1) : events,
                readers = new Map(source.rows.map((row, index) => [events[index]!.opId, row.readers]));
              await rebuildPgProjection(client, scope, {
                events: replayEvents,
                sourceRevision: events.at(-1)!.workspaceRevision,
                readEventReaders: (event) => readers.get(event.opId) ?? [],
                readContentBlob: async () => null,
              });
            } finally {
              client.query = raw as typeof client.query;
            }
            const sourceEventRows = reads.get(SOURCE_EVENTS_SQL),
              fullTaskSnapshotScans = statements.filter((query) => query === TASK_SNAPSHOT_SCAN_SQL).length,
              wholeTableSummaryCheck = statements.find(
                (query) => query.includes("ha_event_summary_state") && query.includes("summary_json IS NULL"),
              );
            assert.equal(sourceEventRows, 2_000);
            assert.equal(
              fullTaskSnapshotScans,
              0,
              `complete buffered replay must not read the full task snapshot table: ${JSON.stringify(Object.fromEntries(reads))}`,
            );
            assert.equal(
              wholeTableSummaryCheck !== undefined,
              replay === 2,
              replay === 2
                ? "partial replay must retain the pending-summary check"
                : "full replay should not scan all events again to determine summary readiness",
            );
            const sqlRowsRead = [...reads.values()].reduce((total, rows) => total + rows, 0);
            if (replay !== 2)
              assert.ok(
                sqlRowsRead <= 2_001,
                `full replay SQL row reads exceeded the unchanged G38 slope budget: ${sqlRowsRead}; ${JSON.stringify(Object.fromEntries(reads))}`,
              );
          },
          scope,
        );
      }
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});
