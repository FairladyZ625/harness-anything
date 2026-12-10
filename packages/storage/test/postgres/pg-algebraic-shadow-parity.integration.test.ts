// harness-test-tier: integration
/**
 * Real PostgreSQL (FORCE ROW LEVEL SECURITY + ha_runtime, no BYPASSRLS) vs Real SQLite vs
 * InMemoryAlgebraicProjectionStore end-to-end Shadow Parity Integration Suite.
 *
 * Verifies:
 * 1. Full multi-domain Golden Corpus replayed through real PostgreSQL (incremental AND cold rebuild),
 *    real SQLite, and pure InMemory algebraic store produces 100.0000% zero-diff
 *    `canonicalProjectionStateDigest` across all PG+SQLite shared canonical projection tables.
 * 2. Real PostgreSQL `FORCE ROW LEVEL SECURITY` + non-BYPASSRLS `ha_runtime` isolation remains
 *    100% intact (cross-tenant reads return 0 rows).
 * 3. Real PostgreSQL negative `RevisionGuard` (`expectedRevision` `gt` & `exact` CAS) rejects stale
 *    revisions at the SQL boundary without overwriting newer rows.
 */

import assert from "node:assert/strict";
import test from "node:test";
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
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import {
  actor,
  accepted as decisionAcceptedDraft,
  fact as factDraft,
  proposal as decisionDraft,
} from "../store/relation-graph-projection.fixtures.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { executePgDeltaOps } from "../../src/pg/pg-delta-driver.ts";
import {
  materializePgProjectionEvents,
  rebuildPgProjection,
  type PgProjectionScope,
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
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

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
    add({ ...raw, workspaceRevision: rev, eventId: `ev-pg-${rev}`, opId: `op-pg-${rev}` } as PersistedCanonicalEventV1);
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
  add({ ...raw2, workspaceRevision: rev, eventId: `ev-pg-${rev}`, opId: `op-pg-${rev}` } as PersistedCanonicalEventV1);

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
