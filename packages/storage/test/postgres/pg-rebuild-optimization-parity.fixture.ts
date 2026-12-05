import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PoolClient } from "pg";
import { canonicalEventEntityRefs, runtimeEventContentClaims } from "@harness-anything/kernel";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  compileDecisionWrite,
  reduceDecisionDocument,
} from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import { compileEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import { compileEntityUpsert } from "@harness-anything/kernel/internal/domain/entity-event-compile.ts";
import { compileFactArchiveWrite, compileFactWrite } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import {
  compileRelationCreatedEvent,
  compileRelationReconfirmedEvent,
  compileRelationRetiredEvent,
  relationEventWritePlan,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { PG_PROJECTION_AUDIT_TABLES } from "../../src/pg/pg-projection-schema.ts";
import { readPgProjectionStoredRows } from "../../src/pg/pg-projection-stored-rows.ts";
import { pgDefaultEventSummaryEntry } from "../../src/pg/pg-event-read-index-migration.ts";
import { materializePgProjectionEvent, rebuildPgProjectionStream } from "../../src/pg/pg-task-event-materialize.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { loadPgMigrationManifest } from "../../src/migration/postgres-import.ts";
import { auditPgProjectionRows } from "../../src/migration/postgres-projection-audit.ts";
import { openSqliteMigrationEndpoint } from "../../src/migration/sqlite-endpoint.ts";
import type { StorageMigrationManifest } from "../../src/migration/types.ts";
import {
  canonicalEventWritePlan,
  makeTaskEventStore,
  type CanonicalWriteBundle,
} from "../../src/store/task-event-store.ts";
import { initRepo } from "../store/task-event-store.fixtures.ts";
import { outcome, requested, runtimeEvent, started } from "../store/dispatch-lifecycle.fixtures.ts";
import {
  accepted as decisionAcceptedDraft,
  actor,
  fact as factDraft,
  proposal as decisionDraft,
  relation as relationDraft,
} from "../store/relation-graph-projection.fixtures.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

function buildRichParityScenario() {
  const bundles: CanonicalWriteBundle[] = [],
    blobs = new Map<string, Uint8Array>();
  let rev = 0;

  const pushBundle = (bundle: CanonicalWriteBundle) => {
    bundles.push(bundle);
    for (const blob of bundle.blobs) {
      const bytes = typeof blob.body === "string" ? Buffer.from(blob.body, "utf8") : Buffer.from(blob.body);
      blobs.set(blob.sha256, bytes);
    }
  };

  // 1. Target task lifecycle (started -> renewed -> submitted -> done) + second task that stays active to hold archived fact
  const targetLifecycle = lifecycleFixture({ taskId: "task_target_opt", executionId: "exec_target_opt" }).events;
  const targetCreated = { ...targetLifecycle[0]!, workspaceRevision: ++rev, eventId: `evt-${rev}`, opId: `op-${rev}` };
  pushBundle({ event: targetCreated, plan: taskLifecycleWritePlan(targetCreated), blobs: [] });

  const holderLifecycle = lifecycleFixture({ taskId: "task_holder_opt", executionId: "exec_holder_opt" }).events;
  const holderCreated = { ...holderLifecycle[0]!, workspaceRevision: ++rev, eventId: `evt-${rev}`, opId: `op-${rev}` };
  pushBundle({ event: holderCreated, plan: taskLifecycleWritePlan(holderCreated), blobs: [] });

  // 2. Entity declaration (agent) -> exercises entity:* witness read-through from buffer
  const agentV1 = compileEntityUpsert({
    eventId: `evt-${++rev}`,
    opId: `op-${rev}`,
    workspaceRevision: rev,
    actor,
    source: "local",
    occurredAt: "2026-11-30T00:01:00.000Z",
    entityKind: "agent",
    entity: {
      schema: "agent-declaration/v1",
      id: "opt-agent",
      name: "Opt Agent V1",
      instructions: "v1",
      runtimes: [{ type: "codex" }],
    },
  });
  const agentV1Rev = rev;
  pushBundle(agentV1);

  // 3. Fact with document + relation to hold it when archived
  const factBase = factDraft(++rev),
    factRec = compileFactWrite({
      event: {
        ...factBase,
        eventId: `evt-${rev}`,
        opId: `op-${rev}`,
        factId: "F-00000101",
        occurredAt: "2026-11-30T00:02:00.000Z",
        payload: {
          ...factBase.payload,
          statement: "PG projection optimization parity fact",
        },
      },
    });
  const factRev = rev;
  pushBundle(factRec);

  // 3b. Decision for source-anchored `derives` relation (`decision/<id>/CH1 --derives--> task/<id>`)
  const proposedBase = decisionDraft(++rev, "dec_opt_1"),
    decisionWrite = compileDecisionWrite({
      event: {
        ...proposedBase,
        eventId: `evt-${rev}`,
        opId: `op-${rev}`,
        occurredAt: "2026-11-30T00:02:30.000Z",
        payload: { ...proposedBase.payload, provenance: factBase.payload.provenance },
      },
      currentDecision: null,
      currentRelations: [],
      currentDocument: null,
      decisionReviewRequirement: "off",
    });
  pushBundle(decisionWrite);

  // 3c. Accept dec_opt_1 before attaching relations so SQLite judgmentConsent cut matches currentRelations: []
  const acceptedBase = decisionAcceptedDraft(++rev, "dec_opt_1"),
    decisionAccepted = compileDecisionWrite({
      event: {
        ...acceptedBase,
        eventId: `evt-${rev}`,
        opId: `op-${rev}`,
        occurredAt: "2026-11-30T00:02:45.000Z",
      },
      currentDecision: reduceDecisionDocument(null, decisionWrite.event),
      currentRelations: [],
      currentDocument: {
        blobSha256: decisionWrite.event.payload.decisionDocumentClaim.sha256,
        body: decisionWrite.body,
      },
      decisionReviewRequirement: "off",
    });
  const acceptedDecisionRev = rev;
  pushBundle(decisionAccepted);

  // 4. Relations: target-anchored (relates), target-presence (depends-on), source-anchored (derives),
  //    entity:* target (relation --relates--> agent/opt-agent), and hold edge (task_holder_opt --evidences--> fact/F-00000101)
  const addRelation = (
    source: string,
    target: string,
    type: Parameters<typeof relationDraft>[0]["type"],
    targetObservedVersion: number | null,
  ) => {
    const { strength: _s, ...record } = relationDraft({ source, target, type });
    const event = compileRelationCreatedEvent({
      opId: `op-${++rev}`,
      workspaceRevision: rev,
      actor,
      source: "local",
      occurredAt: "2026-11-30T00:03:00.000Z",
      record: { ...record, targetObservedVersion },
    });
    pushBundle({ event, plan: relationEventWritePlan(event), blobs: [] });
    return { relationId: record.relation_id, createdEvent: event };
  };

  const relSuspect = addRelation(
    "task/task_holder_opt",
    "task/task_target_opt",
    "relates",
    targetCreated.workspaceRevision,
  );
  const relDepends = addRelation(
    "task/task_holder_opt",
    "task/task_target_opt",
    "depends-on",
    targetCreated.workspaceRevision,
  );
  const relDerives = addRelation("decision/dec_opt_1/CH1", "task/task_target_opt", "derives", acceptedDecisionRev);
  const relAgent = addRelation(`relation/${relSuspect.relationId}`, "agent/opt-agent", "relates", agentV1Rev);
  const relHold = addRelation("task/task_holder_opt", "fact/F-00000101", "evidences", factRev);

  // 5. Archive fact while held by active task_holder_opt -> fact stays active in `document`, hold row created
  const factArchived = compileFactArchiveWrite({
    event: {
      ...factDraft(++rev),
      eventId: `evt-${rev}`,
      opId: `op-${rev}`,
      factId: "F-00000101",
      type: "fact_archived",
      occurredAt: "2026-11-30T00:04:00.000Z",
      payload: {
        ...factBase.payload,
        statement: "PG projection optimization parity fact",
        archiveReason: "test hold settlement",
      },
    },
    retiredDocumentSha256: factRec.event.payload.factsDocumentClaim!.sha256,
  });
  pushBundle(factArchived);

  // 6. Advance task_target_opt through full lifecycle (execution_started, lease_renewed, execution_submitted, task_completed)
  //    This mutates task_target_opt AFTER relSuspect/relDepends/relDerives were written, AND exercises lease-interval openIntervals!
  for (const raw of targetLifecycle.slice(1)) {
    const nextEvent = {
      ...raw,
      workspaceRevision: ++rev,
      eventId: `evt-${rev}`,
      opId: `op-${rev}`,
    };
    pushBundle({ event: nextEvent, plan: taskLifecycleWritePlan(nextEvent), blobs: [] });
  }

  // 7. Update agent/opt-agent -> relAgent write-time freshness stays "current", final ha_relations.freshness becomes "suspect"
  const agentV2 = compileEntityUpsert({
    eventId: `evt-${++rev}`,
    opId: `op-${rev}`,
    workspaceRevision: rev,
    actor,
    source: "local",
    occurredAt: "2026-11-30T00:05:00.000Z",
    entityKind: "agent",
    entity: {
      schema: "agent-declaration/v1",
      id: "opt-agent",
      name: "Opt Agent V2",
      instructions: "v2",
      runtimes: [{ type: "codex" }],
    },
  });
  pushBundle(agentV2);

  // 8. Reconfirm relSuspect and retire relHold -> verifies relation_reconfirmed / relation_retired relation-write shape
  //    AND releasing the hold moves facts/F-00000101.md from `document` to `document-history`!
  const reconfirmed = compileRelationReconfirmedEvent({
    opId: `op-${++rev}`,
    workspaceRevision: rev,
    actor,
    source: "local",
    occurredAt: "2026-11-30T00:06:00.000Z",
    relationId: relSuspect.relationId,
    priorTargetVersion: targetCreated.workspaceRevision,
    targetObservedVersion: targetCreated.workspaceRevision,
    rationale: "reconfirm parity check",
  });
  pushBundle({ event: reconfirmed, plan: relationEventWritePlan(reconfirmed), blobs: [] });

  const retiredHold = compileRelationRetiredEvent({
    opId: `op-${++rev}`,
    workspaceRevision: rev,
    actor,
    source: "local",
    occurredAt: "2026-11-30T00:07:00.000Z",
    relationId: relHold.relationId,
    reason: "release hold so archived fact moves to document-history",
  });
  pushBundle({ event: retiredHold, plan: relationEventWritePlan(retiredHold), blobs: [] });

  // 9. Pin
  const pinOn = compileEntityPinEvent({
    eventId: `evt-${++rev}`,
    opId: `op-${rev}`,
    workspaceRevision: rev,
    actor,
    source: "local",
    occurredAt: "2026-11-30T00:08:00.000Z",
    pinned: true,
    entityRef: "task/task_holder_opt",
  });
  pushBundle(pinOn);

  // 10. Runtime sessions: one settled, one unsettled -> exercises runtime-session triggers, ha_runtime_unsettled,
  //     ha_events.runtime_session_present/unsettled, and dispatch-lifecycle-*!
  const runtimeRaw = [
    requested("dispatch-settled-opt", "session-settled-opt", undefined, { taskId: "task_holder_opt" }),
    started("session-settled-opt"),
    runtimeEvent("runtime_session_exited", { runtimeSessionId: "session-settled-opt" }),
    outcome("session-settled-opt", "succeeded"),
    requested("dispatch-unsettled-opt", "session-unsettled-opt", undefined, { taskId: "task_holder_opt" }),
    started("session-unsettled-opt"),
  ];
  for (const raw of runtimeRaw) {
    const nextEvent = {
      ...raw,
      workspaceRevision: ++rev,
      eventId: `evt-${rev}`,
      opId: `op-${rev}`,
    };
    pushBundle({
      event: nextEvent,
      plan: canonicalEventWritePlan(nextEvent, "agent-runtime/v1", nextEvent.opId),
      blobs: runtimeEventContentClaims(nextEvent).map((claim) => ({ ...claim, body: "" })),
    });
  }

  return {
    bundles,
    events: bundles.map((b) => b.event),
    blobs,
    relationIds: {
      relSuspect: relSuspect.relationId,
      relDepends: relDepends.relationId,
      relDerives: relDerives.relationId,
      relAgent: relAgent.relationId,
      relHold: relHold.relationId,
    },
  };
}

export async function seedScopeLedger(
  client: PoolClient,
  scope: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly policyEpoch: number;
    readonly readers: readonly string[];
  },
  repoId: string,
  events: readonly PersistedCanonicalEventV1[],
  blobs: ReadonlyMap<string, Uint8Array>,
) {
  await client.query(
    "INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,policy_epoch,readers) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, [...scope.readers]],
  );
  for (const [sha256, bytes] of blobs) {
    await client.query(
      "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
      [
        scope.tenantId,
        scope.projectId,
        sha256,
        bytes.byteLength,
        Buffer.from(bytes),
        [...scope.readers],
        scope.policyEpoch,
      ],
    );
  }
  for (const event of events) {
    const eventJson = JSON.stringify(event);
    await client.query(
      `INSERT INTO ha_events(tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,actor_refs,entity_refs,readers,policy_epoch,recorded_at,recorded_at_text,default_summary_json)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::timestamptz,$15,$16)`,
      [
        scope.tenantId,
        scope.projectId,
        repoId,
        event.workspaceRevision,
        event.opId,
        event.eventId,
        event.type,
        eventJson,
        `sha256:${event.opId}`,
        event.occurredAt,
        [event.actor.principal.personId, ...(event.actor.executor ? [event.actor.executor.id] : [])],
        canonicalEventEntityRefs(event),
        [...scope.readers],
        scope.policyEpoch,
        event.occurredAt,
        pgDefaultEventSummaryEntry(event).summaryJson,
      ],
    );
  }
}

export async function snapshotAuditTables(
  client: PoolClient,
  scope: { readonly tenantId: string; readonly projectId: string; readonly policyEpoch: number },
) {
  const tables: Record<string, unknown[]> = {};
  for (const table of [...PG_PROJECTION_AUDIT_TABLES, "ha_runtime_unsettled", "ha_relation_freshness_dirty"]) {
    tables[table] = (
      await readPgProjectionStoredRows(client, table, scope, {
        excludeColumns: ["tenant_id", "updated_at", "state_digest"],
      })
    ).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  const eventSessionFlags = (
    await client.query<{ revision: string; runtime_session_present: boolean; runtime_session_unsettled: boolean }>(
      `SELECT revision::text, runtime_session_present, runtime_session_unsettled
       FROM ha_events
       WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND event_type='runtime_dispatch_requested'
       ORDER BY revision`,
      [scope.tenantId, scope.projectId, scope.policyEpoch],
    )
  ).rows;
  return { tables, eventSessionFlags };
}

export async function assertPgRebuildOptimizationParity(): Promise<void> {
  const fixture = await pgRuntimeFixture(),
    scenario = buildRichParityScenario(),
    repoId = "rebuild-opt-parity",
    incScope = { tenantId: "opt-inc", projectId: "opt-proj", policyEpoch: 0, readers: [] as readonly string[] },
    rebSingleScope = {
      tenantId: "opt-reb-single",
      projectId: "opt-proj",
      policyEpoch: 0,
      readers: [] as readonly string[],
    },
    rebMultiScope = {
      tenantId: "opt-reb-multi",
      projectId: "opt-proj",
      policyEpoch: 0,
      readers: [] as readonly string[],
    };
  try {
    // Verify Layer 2 partial index exists in schema
    const indexCheck = await fixture.adminPool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE indexname = 'ha_projection_document_history_path'",
    );
    assert.equal(indexCheck.rows.length, 1, "ha_projection_document_history_path partial index must exist");

    // 1. Live event-by-event materialization baseline (unbuffered, no rebuild tracker)
    let baseline!: Awaited<ReturnType<typeof snapshotAuditTables>>;
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        await seedScopeLedger(client, incScope, repoId, scenario.events, scenario.blobs);
        for (const event of scenario.events) {
          await materializePgProjectionEvent(client, incScope, {
            event,
            sourceRevision: event.workspaceRevision,
            sourceHeadRevision: scenario.events.at(-1)!.workspaceRevision,
            readContentBlob: (sha) => scenario.blobs.get(sha) ?? null,
          });
        }
        baseline = await snapshotAuditTables(client, incScope);
      },
      incScope,
    );

    // 2. Optimized streaming rebuild (single final buffer flush) with query assertions
    let singleFlush!: Awaited<ReturnType<typeof snapshotAuditTables>>;
    let lateralFreshnessCalls = 0,
      leaseReadIndexChecks = 0,
      docHistoryScansBeforeFirstHistory = 0,
      sawHoldRetirement = false;
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        await seedScopeLedger(client, rebSingleScope, repoId, scenario.events, scenario.blobs);
        const rawQuery = client.query.bind(client);
        client.query = ((sql: unknown, ...rest: unknown[]) => {
          if (typeof sql === "string") {
            if (sql.includes("SELECT DISTINCT ON (relation_id)")) lateralFreshnessCalls++;
            if (sql.includes("model='lease-interval'") && sql.includes("read_index_version")) leaseReadIndexChecks++;
            if (
              sql.includes("model='document-history'") &&
              sql.includes("SELECT entity_id,value") &&
              !sawHoldRetirement
            )
              docHistoryScansBeforeFirstHistory++;
            if (sql.includes("model='document-history'") && sql.includes("INSERT INTO ha_projection_values"))
              sawHoldRetirement = true;
          }
          return (rawQuery as (...args: unknown[]) => unknown)(sql, ...rest);
        }) as PoolClient["query"];
        try {
          async function* batches() {
            yield { events: scenario.events };
          }
          await rebuildPgProjectionStream(client, rebSingleScope, {
            batches: batches(),
            sourceRevision: scenario.events.at(-1)!.workspaceRevision,
            readContentBlob: (sha) => scenario.blobs.get(sha) ?? null,
          });
        } finally {
          client.query = rawQuery as PoolClient["query"];
        }
        singleFlush = await snapshotAuditTables(client, rebSingleScope);

        // Verify write-time freshness in relation-write vs final cut freshness in ha_relations
        const relRows = await client.query<{ relation_id: string; freshness: string }>(
          "SELECT relation_id, freshness FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
          [rebSingleScope.tenantId, rebSingleScope.projectId, rebSingleScope.policyEpoch],
        );
        const finalFreshness = new Map(relRows.rows.map((r) => [r.relation_id, r.freshness]));
        assert.equal(finalFreshness.get(scenario.relationIds.relAgent), "suspect");
        assert.equal(finalFreshness.get(scenario.relationIds.relDepends), "current");
        assert.equal(finalFreshness.get(scenario.relationIds.relDerives), "current");

        const relWriteAgent = await client.query<{ value: string }>(
          "SELECT value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='relation-write' AND entity_id=$4",
          [
            rebSingleScope.tenantId,
            rebSingleScope.projectId,
            rebSingleScope.policyEpoch,
            scenario.relationIds.relAgent,
          ],
        );
        assert.equal(
          (JSON.parse(relWriteAgent.rows[0]!.value) as { freshness: string }).freshness,
          "current",
          "relation-write retains write-time freshness snapshot",
        );

        // Verify archived fact moved to document-history after hold retirement
        const docHistory = await client.query<{ entity_id: string }>(
          "SELECT entity_id FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='document-history' AND entity_id='facts/F-00000101.md'",
          [rebSingleScope.tenantId, rebSingleScope.projectId, rebSingleScope.policyEpoch],
        );
        assert.equal(docHistory.rows.length, 1);
        await client.query("ANALYZE ha_relations, ha_projection_values, ha_task_snapshots, ha_decisions, ha_facts");
      },
      rebSingleScope,
    );

    assert.ok(
      lateralFreshnessCalls <= 1,
      "rebuild may run one set-based LATERAL refresh for all transaction-owned dirty refs",
    );
    assert.equal(leaseReadIndexChecks, 0, "rebuild must skip assertPgReadIndexReady on lease-interval");
    assert.equal(
      docHistoryScansBeforeFirstHistory,
      0,
      "rebuild tracker must skip document-history prefix scans while no history exists",
    );
    assert.equal(singleFlush.tables.ha_relation_freshness_dirty!.length, 0);
    assert.equal(
      singleFlush.tables.ha_runtime_unsettled!.length,
      1,
      "unsettled session retained in ha_runtime_unsettled",
    );
    assert.deepEqual(singleFlush, baseline, "single-flush rebuild must match live materialization bit-for-bit");

    // 3. Optimized streaming rebuild with tiny buffer cap (valueBufferMaxEntries = 2) forcing repeated mid-rebuild flushes
    let multiFlush!: Awaited<ReturnType<typeof snapshotAuditTables>>;
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        await seedScopeLedger(client, rebMultiScope, repoId, scenario.events, scenario.blobs);
        async function* batches() {
          yield { events: scenario.events };
        }
        await rebuildPgProjectionStream(client, rebMultiScope, {
          batches: batches(),
          sourceRevision: scenario.events.at(-1)!.workspaceRevision,
          readContentBlob: (sha) => scenario.blobs.get(sha) ?? null,
          valueBufferMaxEntries: 2,
        });
        multiFlush = await snapshotAuditTables(client, rebMultiScope);
      },
      rebMultiScope,
    );
    assert.deepEqual(multiFlush, baseline, "multi-flush rebuild must match live materialization bit-for-bit");
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
}

export async function assertPgMigrationResumeSkipAndDefaultSummary(): Promise<void> {
  const fixture = await pgRuntimeFixture(),
    root = mkdtempSync(path.join(tmpdir(), "ha-pg-mig-fast-resume-")),
    sourceRoot = path.join(root, "source"),
    exportDir = path.join(root, "export"),
    repoId = "fast-resume-repo",
    scope = {
      tenantId: "fast-resume-tenant",
      projectId: "fast-resume-project",
      policyEpoch: 0,
      readers: [] as readonly string[],
    },
    scenario = buildRichParityScenario();
  try {
    mkdirSync(sourceRoot, { recursive: true });
    initRepo(sourceRoot);
    const writer = makeTaskEventStore({ repoId, rootDir: sourceRoot });
    // Exclude the unsettled runtime session so cold migration freeze succeeds cleanly
    for (const bundle of scenario.bundles.slice(0, -2)) writer.append(bundle);
    await writer.drain();

    const source = openSqliteMigrationEndpoint({ rootDir: sourceRoot, repoId, scope }),
      target = await openPgMigrationEndpoint({ pool: fixture.adminPool, repoId, scope });
    try {
      let step6SummaryUpdatedRows = 0;
      const origQuery = fixture.adminPool.query.bind(fixture.adminPool);
      const origConnect = fixture.adminPool.connect.bind(fixture.adminPool);
      const wrapClient = (
        client: PoolClient,
        counters: {
          blobInserts: number;
          eventInserts: number;
          docHeadUpdates: number;
          outcomeInserts: number;
          summaryUpdates: number;
        },
      ) => {
        const raw = client.query.bind(client);
        client.query = (async (sql: unknown, ...rest: unknown[]) => {
          const res = (await (raw as (...args: unknown[]) => Promise<{ rowCount?: number | null }>)(sql, ...rest)) as {
            rowCount?: number | null;
          };
          if (typeof sql === "string") {
            if (sql.includes("INSERT INTO ha_content_blobs")) counters.blobInserts++;
            if (sql.includes("INSERT INTO ha_events")) counters.eventInserts++;
            if (sql.includes("INSERT INTO ha_document_heads")) counters.docHeadUpdates += res.rowCount ?? 0;
            if (sql.includes("INSERT INTO ha_command_outcomes")) counters.outcomeInserts++;
            if (sql.includes("UPDATE ha_events AS e") && sql.includes("SET default_summary_json"))
              counters.summaryUpdates++;
          }
          return res;
        }) as PoolClient["query"];
        return () => {
          client.query = raw as PoolClient["query"];
        };
      };

      const installConnectSpy = (counters: {
        blobInserts: number;
        eventInserts: number;
        docHeadUpdates: number;
        outcomeInserts: number;
        summaryUpdates: number;
      }) => {
        const restores: (() => void)[] = [];
        const wrapped = new WeakSet<PoolClient>();
        fixture.adminPool.connect = ((...args: unknown[]) => {
          if (typeof args[0] === "function") return (origConnect as (...a: unknown[]) => unknown)(...args);
          return (origConnect as (...a: unknown[]) => Promise<PoolClient>)(...args).then((client) => {
            if (!wrapped.has(client)) {
              wrapped.add(client);
              restores.push(wrapClient(client, counters));
            }
            return client;
          });
        }) as typeof fixture.adminPool.connect;
        return () => {
          fixture.adminPool.connect = origConnect;
          for (const restore of restores.splice(0)) restore();
        };
      };

      // Initial full SQLite -> PostgreSQL migration (runs loadPgMigrationManifest + auditPgProjectionRows + auditMigrationProjection)
      const initialCounters = {
        blobInserts: 0,
        eventInserts: 0,
        docHeadUpdates: 0,
        outcomeInserts: 0,
        summaryUpdates: 0,
      };
      const restoreInitial = installConnectSpy(initialCounters);
      try {
        const receipt = await migrateStorage({
          repoId,
          runId: "fast-resume-run",
          source,
          target,
          exportDirectory: exportDir,
        });
        assert.equal(receipt.phase, "target_activated");
      } finally {
        restoreInitial();
      }
      step6SummaryUpdatedRows = initialCounters.summaryUpdates;
      assert.equal(
        step6SummaryUpdatedRows,
        0,
        "Step 3 pre-populated default_summary_json so Step 6 fillPgDefaultEventSummaries must update 0 rows",
      );

      // Verify stored default_summary_json matches pgDefaultEventSummaryEntry for every imported event
      const storedEvents = await origQuery<{ revision: string; event_json: string; default_summary_json: string }>(
        "SELECT revision::text, event_json, default_summary_json FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ORDER BY revision",
        [scope.tenantId, scope.projectId, repoId],
      );
      assert.equal(storedEvents.rows.length, scenario.bundles.length - 2);
      for (const row of storedEvents.rows) {
        const parsed = JSON.parse(row.event_json) as PersistedCanonicalEventV1;
        assert.equal(row.default_summary_json, pgDefaultEventSummaryEntry(parsed, Number(row.revision)).summaryJson);
      }

      // Reset migration_control to prepared so we can re-run loadPgMigrationManifest for full fast-skip test
      const manifest = JSON.parse(
        readFileSync(path.join(exportDir, "manifest.json"), "utf8"),
      ) as StorageMigrationManifest;
      const preparedControl = {
        schema: "storage-migration-control/v1",
        runId: manifest.runId,
        role: "target",
        phase: "prepared",
        epoch: 10,
        updatedAt: "2026-11-30T00:10:00.000Z",
      } as const;
      const preparedAuthority = async () => ({
        migration_control: preparedControl,
        activation_markers: {},
        writer_epoch: "10",
      });

      const resumeCounters = {
        blobInserts: 0,
        eventInserts: 0,
        docHeadUpdates: 0,
        outcomeInserts: 0,
        summaryUpdates: 0,
      };
      const restoreResume = installConnectSpy(resumeCounters);
      try {
        await loadPgMigrationManifest({
          pool: fixture.adminPool,
          repoId,
          manifest,
          exportDirectory: exportDir,
          manifestValidated: true,
          authority: preparedAuthority,
        });
      } finally {
        restoreResume();
      }
      assert.equal(resumeCounters.blobInserts, 0, "full resume skips all already-imported blobs");
      assert.equal(resumeCounters.eventInserts, 0, "full resume skips all already-imported events");
      assert.equal(resumeCounters.docHeadUpdates, 0, "full resume skips unchanged document heads");
      assert.equal(resumeCounters.outcomeInserts, 0, "full resume skips all already-imported outcomes");
      assert.equal(resumeCounters.summaryUpdates, 0, "full resume updates 0 event summaries");

      // Partial resume: delete 1 blob, tail 2 events, and 2 outcomes, then resume and verify auditPgProjectionRows passes
      await origQuery(
        `DELETE FROM ha_content_blobs WHERE (tenant_id, project_id, sha256) IN (
           SELECT tenant_id, project_id, sha256 FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 LIMIT 1
         )`,
        [scope.tenantId, scope.projectId],
      );
      await origQuery("DELETE FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND revision > $4", [
        scope.tenantId,
        scope.projectId,
        repoId,
        storedEvents.rows.length - 2,
      ]);
      await origQuery(
        `DELETE FROM ha_command_outcomes WHERE (tenant_id, project_id, repo_id, op_id) IN (
           SELECT tenant_id, project_id, repo_id, op_id FROM ha_command_outcomes WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 LIMIT 2
         )`,
        [scope.tenantId, scope.projectId, repoId],
      );

      const partialCounters = {
        blobInserts: 0,
        eventInserts: 0,
        docHeadUpdates: 0,
        outcomeInserts: 0,
        summaryUpdates: 0,
      };
      const restorePartial = installConnectSpy(partialCounters);
      try {
        await loadPgMigrationManifest({
          pool: fixture.adminPool,
          repoId,
          manifest,
          exportDirectory: exportDir,
          manifestValidated: true,
          authority: preparedAuthority,
        });
      } finally {
        restorePartial();
      }
      assert.equal(partialCounters.blobInserts, 1, "partial resume inserts only missing blobs");
      assert.equal(partialCounters.eventInserts, 1, "partial resume inserts only tail missing events");
      assert.equal(partialCounters.outcomeInserts, 1, "partial resume inserts only missing outcomes");
      assert.equal(partialCounters.summaryUpdates, 0, "partial resume keeps Step 6 summary updates at 0");

      await auditPgProjectionRows(fixture.adminPool, fixture.adminPool, {
        scope,
        repoId,
        cutRevision: storedEvents.rows.length,
      });
    } finally {
      await source.close();
      await target.close();
    }
  } finally {
    await fixture.pool.end();
    await fixture.close();
    removeTempRepository(root);
  }
}
