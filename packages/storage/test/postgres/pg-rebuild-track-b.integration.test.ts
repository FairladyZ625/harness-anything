// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { DOC_POLICY_ID, type DocEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { compileEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import type { ArchivedExecutionV0 } from "@harness-anything/kernel/internal/domain/execution.ts";
import { compileFactArchiveWrite, compileFactWrite } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import {
  MIGRATION_DOCUMENT_POLICY_ID,
  MIGRATION_IMPORT_SOURCE,
  type MigrationImportEventV1,
} from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import type { PresetSnapshotUpgradeEventV1 } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import {
  compileRelationCreatedEvent,
  compileRelationRetiredEvent,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import type { TaskBootstrapEventV1 } from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { sha256Text, stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { eventAt } from "../store/task-event-store.fixtures.ts";
import {
  materializePgProjectionEvent,
  projectionStateDigest,
  rebuildPgProjection,
  rebuildPgProjectionStream,
} from "../../src/pg/pg-task-event-materialize.ts";
import type { PgDocumentPointerBuffer } from "../../src/pg/pg-document-pointer-buffer.ts";
import type { PgTaskSnapshotBuffer } from "../../src/pg/pg-task-snapshot-buffer.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { actor, fact as factDraft, relation as relationDraft } from "../store/relation-graph-projection.fixtures.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { seedScopeLedger, snapshotAuditTables } from "./pg-rebuild-optimization-parity.fixture.ts";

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
    restamp = (raw: PersistedCanonicalEventV1, tag: string) => ({ ...raw, ...stamp(tag), occurredAt: raw.occurredAt });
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
