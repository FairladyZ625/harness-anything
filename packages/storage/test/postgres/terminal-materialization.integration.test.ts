// harness-test-tier: integration
import test, { after, describe, before } from "node:test";
import assert from "node:assert/strict";
import { canonicalEventCut } from "@harness-anything/kernel";
import {
  DOC_CODEC_ID,
  DOC_POLICY_ID,
  docSyncWritePlan,
  type DocumentState,
  type DocEventV1,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { getPgProjectionValue } from "../../src/pg/pg-projection-values.ts";
import {
  withPostgresTransaction,
  backfillConfirmedLegacyOutcomes,
  isSyncRepWaitInterruptedNotice,
  afterPostgresCommit,
  resolveConfirmedRepoCut,
} from "../../src/postgres/transaction.ts";
import { materializePgProjectionEvent, rebuildPgProjection } from "../../src/pg/pg-task-event-materialize.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { archivedFactUpgradeHistory, assertTerminalMaterialization } from "../terminal-materialization.fixture.ts";
import {
  initializePgTerminalMaterialization,
  materializePgQueryModels,
} from "../../src/pg/pg-query-model-materialize.ts";
import { bundle, eventAt, docBundle } from "../store/task-event-store.fixtures.ts";
import {
  emptyTaskLifecycleSnapshot,
  reduceTaskEvent,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { reduceRelationEntity } from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { actor, relation } from "../store/relation-graph-projection.fixtures.ts";
import { createPgTaskProjectionSource } from "../../src/pg/pg-task-source.ts";
import {
  backfillPgRelationFreshnessPage,
  refreshPgDirtyRelationFreshness,
} from "../../src/pg/pg-relation-freshness.ts";
import { PG_PROJECTION_SCHEMA_VERSION } from "../../src/pg/pg-projection-schema.ts";
import { Pool } from "pg";
import { EventEmitter, once } from "node:events";
import { randomUUID } from "node:crypto";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import path, { join } from "node:path";
import {
  makePostgresTaskEventStore,
  type PostgresTaskEventStoreRequest,
} from "../../src/postgres/pg-task-event-store.ts";
import { pgReplicationHead, pgReplicationPage, pgOutcomes } from "../../src/postgres/pg-replication.ts";
import { prepareSqlBaseBackup } from "../../src/postgres/pg-basebackup.ts";
import { openSqliteEventStore } from "../../src/store/sqlite-event-store.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../../src/fleet-basebackup-layout.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { executePostgresRead } from "../../src/postgres/pg-event-store.ts";
import { createMigrationGrant } from "../../src/migration/postgres-grant.ts";
import { tracedPgReads, explainNodes } from "./pg-explain.fixture.ts";
import { assertPerformanceBudget } from "../../../../tools/fixtures/performance-budget.ts";
import { MessageChannel, Worker } from "node:worker_threads";
import { waitForPgQueryWorker } from "../../src/pg/pg-task-query-reader.ts";
import { makeTaskEventReader, makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { makeDaemonProjectionReader, openFleetStorage } from "../../src/storage-daemon-composition.ts";
import type { PostgresStorageBackendConfig } from "../../src/storage-backend.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("terminal-materialization", () => {
  test("PostgreSQL in-flight document writes skip settlement while done packages refresh revisions", async () => {
    const fixture = await pgRuntimeFixture(),
      repoId = "document-write-cost",
      scope = { tenantId: "documents", projectId: "cost", policyEpoch: 0, readers: [] },
      backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope }),
      created = eventAt(1),
      maintenanceQueries: string[] = [];
    fixture.pool.on("connect", (client) => {
      client.query = new Proxy(client.query, {
        apply(target, receiver, args) {
          // Count both the combined admission query and any standalone marker lookups.
          if (args[1]?.[3] === "materialization-index" || String(args[0]).includes("'materialization-index'"))
            maintenanceQueries.push(args[0]);
          return Reflect.apply(target, receiver, args);
        },
      });
    });
    try {
      await backend.eventStore.append(bundle(created), 0, { repoId, holderId: "fixture", epoch: 1 });
      let baseLedgerSha = await backend.eventStore.currentCut();
      const documents = [2, 3].map((revision) => {
        const body = `# Batch ${revision}\n`,
          sha256 = sha256Text(body),
          candidate = { sha256, size: Buffer.byteLength(body), mediaType: "text/markdown" },
          event: DocEventV1 = {
            schema: "doc-event/v1",
            type: "documents_written",
            eventId: `batch-${revision}`,
            opId: `batch-${revision}`,
            workspaceRevision: revision,
            actor: created.actor,
            source: created.source,
            occurredAt: created.occurredAt,
            payload: {
              executionId: "fixture",
              baseLedgerSha,
              changes: [
                {
                  path: `tasks/${created.taskId}-replay-task/artifacts/batch-${revision}.md`,
                  baseBlobSha256: null,
                  policyId: DOC_POLICY_ID,
                  candidate,
                  regionProofs: [
                    {
                      regionId: "heading/shared",
                      policyId: DOC_POLICY_ID,
                      codecId: DOC_CODEC_ID,
                      baseSha256: sha256Text(""),
                      candidateSha256: sha256,
                      insertBytes: Buffer.byteLength(body),
                    },
                  ],
                },
              ],
            },
          };
        const { opId: _opId, ...nextCut } = canonicalEventCut(repoId, event);
        baseLedgerSha = nextCut;
        return { event, plan: docSyncWritePlan(event), blobs: [{ ...candidate, body }] };
      });
      maintenanceQueries.length = 0;
      await backend.eventStore.append({ ...documents[1]!, preceding: [documents[0]!] }, 1, {
        repoId,
        holderId: "fixture",
        epoch: 1,
      });
      assert.equal(maintenanceQueries.length, 1, "both markers share the generation read once per batch");
      for (const key of ["ha_projection_meta", "'v2'", "'history-v1'"])
        assert.ok(maintenanceQueries[0]!.includes(key), key);
      const currentCut = await backend.eventStore.currentCut();
      await withPostgresTransaction(
        fixture.pool,
        async (client) => {
          const row = await client.query<{ package_path: string }>(
            "SELECT package_path FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND task_id=$3",
            [scope.tenantId, scope.projectId, created.taskId],
          );
          for (const [index, status] of ["planned", "active", "done"].entries()) {
            // In-flight owners avoid package settlement; done owners must refresh even
            // unchanged package documents. Lifecycle acceptance has the full contract below.
            await client.query(
              "UPDATE ha_task_snapshots SET snapshot=jsonb_set(snapshot,'{task,status}',to_jsonb($4::text)),task_status=$4 WHERE tenant_id=$1 AND project_id=$2 AND task_id=$3",
              [scope.tenantId, scope.projectId, created.taskId, status],
            );
            const path = `${row.rows[0]!.package_path}/artifacts/${status}.md`,
              body = `# ${status}\n`,
              sha256 = sha256Text(body),
              event: DocEventV1 = {
                schema: "doc-event/v1",
                type: "documents_written",
                eventId: `doc-${status}`,
                opId: `doc-${status}`,
                workspaceRevision: index + 4,
                actor: created.actor,
                source: created.source,
                occurredAt: created.occurredAt,
                payload: {
                  executionId: "fixture",
                  baseLedgerSha: currentCut,
                  changes: [
                    {
                      path,
                      baseBlobSha256: null,
                      policyId: "document/v1",
                      candidate: { sha256, size: Buffer.byteLength(body), mediaType: "text/markdown" },
                      regionProofs: [],
                    },
                  ],
                },
              },
              queries: string[] = [],
              observed = new Proxy(client, {
                get(target, key) {
                  if (key === "query")
                    return (sql: string, values?: unknown[]) => {
                      queries.push(`${sql} ${JSON.stringify(values)}`);
                      return target.query(sql, values);
                    };
                  return Reflect.get(target, key);
                },
              });
            await materializePgQueryModels(
              observed,
              scope,
              // Canonical batches accumulate artifact writes for one outer flush.
              { event, artifacts: new Map(), readContentBlob: () => Buffer.from(body) },
              null,
            );
            if (status !== "done") {
              assert.equal(queries.length, 2, `${status}: only document upsert and indexed task eligibility lookup`);
              assert.ok(
                queries.every((sql) => !/document-history|materialization-hold|ha_relations/u.test(sql)),
                queries.join("\n"),
              );
            } else {
              const documents = await client.query<{ workspace_revision: string }>(
                "SELECT workspace_revision FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='document' AND entity_id LIKE $4",
                [scope.tenantId, scope.projectId, scope.policyEpoch, `${row.rows[0]!.package_path}/%`],
              );
              assert.equal(documents.rows.length, 3, "the package includes two unchanged prior-state documents");
              assert.deepEqual(
                documents.rows.map(({ workspace_revision }) => Number(workspace_revision)),
                Array(3).fill(event.workspaceRevision),
                "done Task document edits refresh the whole materialized package revision",
              );
            }
            assert.equal((await getPgProjectionValue<DocumentState>(client, scope, "document", path))?.body, body);
            assert.equal(await getPgProjectionValue(client, scope, "document-history", path), null);
          }
        },
        scope,
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("PostgreSQL terminal documents retain canonical holds and unlock incrementally", async () => {
    const fixture = await pgRuntimeFixture(),
      repoId = "terminal-materialization",
      scope = { tenantId: "terminal", projectId: "materialization", policyEpoch: 0, readers: [] },
      backend = createPgStorageBackend({
        pool: fixture.pool,
        repoId,
        scope,
      });
    let revision = 0;
    try {
      await assertTerminalMaterialization({
        append: async (bundle) => {
          await backend.eventStore.append(bundle, revision, { repoId, holderId: "fixture", epoch: 1 });
          revision++;
        },
        replayAcceptedDocument: (bundle) =>
          withPostgresTransaction(
            fixture.pool,
            (client) =>
              materializePgProjectionEvent(client, scope, {
                event: bundle.event,
                readContentBlob: (sha256) => {
                  const blob = bundle.blobs.find((entry) => entry.sha256 === sha256);
                  return blob ? Buffer.from(blob.body) : null;
                },
              }),
            scope,
          ),
        // Historical replay advances A3 beyond this fixture's accepting store. Inspect its rows
        // directly; public reads correctly refuse a projection cut ahead of the canonical ledger.
        document: (path) =>
          withPostgresTransaction(
            fixture.pool,
            (client) => getPgProjectionValue<DocumentState>(client, scope, "document", path),
            scope,
          ),
        history: (path) =>
          withPostgresTransaction(
            fixture.pool,
            (client) => getPgProjectionValue<DocumentState>(client, scope, "document-history", path),
            scope,
          ),
        fact: async (id) => (await backend.projection.readFact(id)).fact,
        decision: async (id) => (await backend.projection.readDecision(id)).decision,
      });
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("PostgreSQL archived Facts survive warm upgrade and preserve cold history", async () => {
    const fixture = await pgRuntimeFixture(),
      scope = { tenantId: "warm", projectId: "history", policyEpoch: 0, readers: [] },
      repoId = "archived-fact-upgrade",
      backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope }),
      paths = ["facts/F-00000010.md", "facts/F-00000011.md"];
    try {
      let revision = 0;
      for (const bundle of archivedFactUpgradeHistory()) {
        await backend.eventStore.append(bundle, revision, { repoId, holderId: "fixture", epoch: 1 });
        revision++;
      }
      const history = () =>
          Promise.all(paths.map((path) => backend.projection.readDocumentHistory(path).then((read) => read.document))),
        expected = await history();
      await withPostgresTransaction(
        fixture.pool,
        async (client) => {
          await client.query(
            "DELETE FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND model IN ('document-history','materialization-index')",
            [scope.tenantId, scope.projectId],
          );
        },
        scope,
      );
      await assert.rejects(
        withPostgresTransaction(
          fixture.pool,
          async (client) => {
            await client.query("DELETE FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3", [
              scope.tenantId,
              scope.projectId,
              expected[0]!.blobSha256,
            ]);
            await initializePgTerminalMaterialization(client, scope, revision);
          },
          scope,
        ),
        /projection document blob .* is unavailable/u,
      );
      await withPostgresTransaction(
        fixture.pool,
        async (client) => {
          const partial = await client.query(
            "SELECT 1 FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND model='document-history'",
            [scope.tenantId, scope.projectId],
          );
          assert.equal(partial.rows.length, 0, "partial recovery rolls back");
          assert.equal(
            await getPgProjectionValue(client, scope, "materialization-index", "history-v1"),
            null,
            "failed recovery never commits its marker",
          );
          await initializePgTerminalMaterialization(client, scope, revision);
        },
        scope,
      );
      assert.deepEqual(await history(), expected);
      await withPostgresTransaction(
        fixture.pool,
        (client) => initializePgTerminalMaterialization(client, scope, revision),
        scope,
      );
      assert.deepEqual(await history(), expected, "upgrade is idempotent");
      assert.ok(
        (await Promise.all(paths.map((path) => backend.projection.readDocument(path)))).every(
          (read) => read.document === null,
        ),
      );
      await withPostgresTransaction(
        fixture.pool,
        (client) =>
          rebuildPgProjection(client, scope, {
            events: archivedFactUpgradeHistory().map(({ event }) => event),
            sourceRevision: revision,
            readContentBlob: async (sha256) =>
              (
                await client.query<{ body: Buffer }>(
                  "SELECT body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
                  [scope.tenantId, scope.projectId, sha256],
                )
              ).rows[0]?.body ?? null,
          }),
        scope,
      );
      assert.deepEqual(await history(), expected, "warm and cold histories agree");
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-freshness-visibility", () => {
  // One managed PostgreSQL serves every case; each case owns its own tenant scope.
  let fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>;
  before(async () => {
    fixture = await pgRuntimeFixture();
  });
  after(async () => {
    await fixture.pool.end();
    await fixture.close();
  });

  test("one visible relation has the same global freshness at every supported reader cut", async () => {
    const scope = { tenantId: "freshness-visibility", projectId: "freshness-visibility", policyEpoch: 1 },
      repoId = "visibility",
      events = lifecycleFixture({ taskId: "task_target", executionId: "execution_target" }).events;
    let snapshot = emptyTaskLifecycleSnapshot(0);
    for (const event of events) snapshot = reduceTaskEvent(snapshot, event);
    const version = events.at(-1)!.workspaceRevision,
      { strength: _strength, ...record } = relation({
        source: "task/task_source",
        target: "task/task_target",
        type: "depends-on",
      }),
      edge = reduceRelationEntity(null, {
        schema: "relation-event/v1",
        eventId: "visibility",
        opId: "visibility",
        workspaceRevision: version + 1,
        relationId: record.relation_id,
        type: "relation_created",
        actor,
        source: "local",
        occurredAt: "2026-11-05T00:00:00.000Z",
        payload: { relation: { ...record, targetObservedVersion: version } },
      }),
      { strength: _privateStrength, ...privateRecord } = relation({
        source: "task/task_source",
        target: "task/task_target",
        type: "relates",
      }),
      privateEdge = reduceRelationEntity(null, {
        schema: "relation-event/v1",
        eventId: "visibility-private",
        opId: "visibility-private",
        workspaceRevision: version + 1,
        relationId: privateRecord.relation_id,
        type: "relation_created",
        actor,
        source: "local",
        occurredAt: "2026-11-05T00:00:00.000Z",
        payload: { relation: { ...privateRecord, targetObservedVersion: version } },
      });
    {
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await client.query(
            `INSERT INTO ha_task_snapshots(tenant_id,project_id,policy_epoch,readers,task_id,workspace_revision,snapshot)
          VALUES($1,$2,$3,ARRAY['alice'],'task_target',$4,$5::jsonb)`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, version, JSON.stringify(snapshot)],
          );
          for (const [readers, relation] of [
            [["alice", "bob"], edge],
            [["alice"], privateEdge],
          ] as const)
            await client.query(
              `INSERT INTO ha_relations(tenant_id,project_id,policy_epoch,readers,relation_id,source_ref,target_ref,relation_type,relation_state,workspace_revision,value)
            VALUES($1,$2,$3,$4::text[],$5,$6,$7,$8,$9,$10,$11::jsonb)`,
              [
                scope.tenantId,
                scope.projectId,
                scope.policyEpoch,
                readers,
                relation.id,
                relation.source,
                relation.target,
                relation.type,
                relation.state,
                version + 1,
                JSON.stringify({ ...relation, sourcePath: "event:visibility", recordIndex: 0 }),
              ],
            );
          await client.query(
            `INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,readers,revision,head_op_id,head_event_digest,head_digest)
          VALUES($1,$2,$3,$4,ARRAY['alice','bob'],$5,'fixture','fixture','fixture')`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, repoId, version + 1],
          );
          await client.query(
            `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
          VALUES($1,$2,$3,$4,$5,$5)`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, PG_PROJECTION_SCHEMA_VERSION, version + 1],
          );
        },
        scope,
      );
      // Rows written without stored freshness (expansion backfill window) are filled in bounded,
      // committed pages; the scope then serves the stored global value.
      let pages = 0;
      for (;;) {
        const page = await withPostgresTransaction(
          fixture.adminPool,
          (client) => backfillPgRelationFreshnessPage(client, scope),
          scope,
        );
        pages += 1;
        if (page.done) break;
        assert.ok(pages < 8, "relation freshness backfill must converge");
      }
      const observed = [];
      // dec_E34C4284B48AFAF152D7BF1980: the target task is visible to alice only, yet the shared edge's
      // freshness is the relation's own value for every reader; readers only decide visibility.
      for (const readers of [[], ["alice"], ["bob"], ["alice", "bob"]]) {
        const source = createPgTaskProjectionSource({
            pool: fixture.pool,
            scope: { ...scope, readers },
            repoId,
            ownsPool: false,
          }),
          all = await source.readRelationQuery({ limit: 10 }),
          current = await source.readRelationQuery({ freshness: "current", limit: 10 }),
          suspect = await source.readRelationQuery({ freshness: "suspect", limit: 10 }),
          shared = all.rows.find((row) => row.relationId === edge.id),
          visible = readers.length === 1 && readers[0] === "bob" ? [edge.id] : [edge.id, privateEdge.id].sort();
        assert.deepEqual(
          all.rows.map((row) => row.relationId),
          visible,
        );
        assert.equal(shared?.freshness, "current");
        assert.equal(shared?.currentTargetVersion, version);
        assert.deepEqual(
          current.rows.map((row) => row.relationId),
          visible,
        );
        assert.equal(suspect.rows.length, 0);
        observed.push({
          readers,
          freshness: shared?.freshness,
          visible: all.rows.length,
          current: current.rows.length,
          suspect: suspect.rows.length,
        });
      }
      process.stdout.write(`FRESHNESS_VISIBILITY ${JSON.stringify({ relationId: edge.id, pages, observed })}\n`);
    }
  });

  test("a write recomputes only its own endpoints' relations; a previous writer's backlog drains in bounded pages", async () => {
    const scope = { tenantId: "freshness-maintenance", projectId: "freshness-maintenance", policyEpoch: 1 },
      keys = [scope.tenantId, scope.projectId, scope.policyEpoch] as const,
      snapshotOf = (taskId: string) => {
        const events = lifecycleFixture({ taskId, executionId: `execution_${taskId}` }).events;
        let snapshot = emptyTaskLifecycleSnapshot(0);
        for (const event of events) snapshot = reduceTaskEvent(snapshot, event);
        return { snapshot, version: events.at(-1)!.workspaceRevision };
      },
      hot = snapshotOf("task_hot"),
      sibling = snapshotOf("task_hot-backup"),
      edgeTo = (source: string, target: string, observed: number) => {
        const { strength: _strength, ...record } = relation({ source, target, type: "relates" });
        return reduceRelationEntity(null, {
          schema: "relation-event/v1",
          eventId: record.relation_id,
          opId: record.relation_id,
          workspaceRevision: observed + 1,
          relationId: record.relation_id,
          type: "relation_created",
          actor,
          source: "local",
          occurredAt: "2026-11-07T00:00:00.000Z",
          payload: { relation: { ...record, targetObservedVersion: observed } },
        });
      },
      hotEdges = ["task/task_a", "task/task_b"].map((source) => edgeTo(source, "task/task_hot", hot.version)),
      // `task/task_hot-backup` shares the hot ref's prefix but is a different, legal entity.
      siblingEdges = ["task/task_c", "task/task_d", "task/task_e", "task/task_f", "task/task_g"].map((source) =>
        edgeTo(source, "task/task_hot-backup", sibling.version),
      ),
      transact = <A>(run: (client: import("pg").PoolClient) => Promise<A>) =>
        withPostgresTransaction(fixture.adminPool, run, scope),
      freshnessOf = async () =>
        new Map(
          (
            await fixture.adminPool.query<{ relation_id: string; freshness: string | null }>(
              "SELECT relation_id, freshness FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
              [...keys],
            )
          ).rows.map((row) => [row.relation_id, row.freshness]),
        ),
      backlog = async () =>
        Number(
          (
            await fixture.adminPool.query<{ n: string }>(
              "SELECT count(*) AS n FROM ha_relation_freshness_dirty WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
              [...keys],
            )
          ).rows[0]!.n,
        );
    await transact(async (client) => {
      for (const [taskId, task] of [
        ["task_hot", hot],
        ["task_hot-backup", sibling],
      ] as const)
        await client.query(
          `INSERT INTO ha_task_snapshots(tenant_id,project_id,policy_epoch,readers,task_id,workspace_revision,snapshot)
           VALUES($1,$2,$3,ARRAY['alice'],$4,$5,$6::jsonb)`,
          [...keys, taskId, task.version, JSON.stringify(task.snapshot)],
        );
      for (const edge of [...hotEdges, ...siblingEdges])
        await client.query(
          `INSERT INTO ha_relations(tenant_id,project_id,policy_epoch,readers,relation_id,source_ref,target_ref,relation_type,relation_state,workspace_revision,value)
           VALUES($1,$2,$3,ARRAY['alice'],$4,$5,$6,$7,$8,$9,$10::jsonb)`,
          [
            ...keys,
            edge.id,
            edge.source,
            edge.target,
            edge.type,
            edge.state,
            Math.max(hot.version, sibling.version) + 1,
            JSON.stringify({ ...edge, sourcePath: "event:maintenance", recordIndex: 0 }),
          ],
        );
    });
    while (!(await transact((client) => backfillPgRelationFreshnessPage(client, scope))).done);
    assert.deepEqual(new Set((await freshnessOf()).values()), new Set(["current"]));

    // A write advancing the hot task recomputes the hot task's two edges in its own transaction and
    // none of the five edges of the prefix-sharing sibling.
    const advanced = await transact(async (client) => {
      await client.query(
        "UPDATE ha_task_snapshots SET workspace_revision = workspace_revision + 10 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id='task_hot'",
        [...keys],
      );
      return refreshPgDirtyRelationFreshness(client, scope);
    });
    assert.equal(advanced, hotEdges.length);
    let stored = await freshnessOf();
    for (const edge of hotEdges) assert.equal(stored.get(edge.id), "suspect");
    for (const edge of siblingEdges) assert.equal(stored.get(edge.id), "current");

    // A previous writer advances the sibling and commits without draining; its marks plus refs of
    // endpoints with no relations form a backlog larger than one expansion page.
    await transact(async (client) => {
      await client.query(
        "UPDATE ha_task_snapshots SET workspace_revision = workspace_revision + 10 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id='task_hot-backup'",
        [...keys],
      );
      await client.query(
        `INSERT INTO ha_relation_freshness_dirty(tenant_id,project_id,policy_epoch,ref)
         SELECT $1, $2, $3, 'task/task_gone_' || n FROM generate_series(1, 300) n`,
        [...keys],
      );
    });
    assert.equal(await backlog(), 301);

    // The current writer's next write drains only what its transaction marked.
    const ownOnly = await transact(async (client) => {
      await client.query(
        "UPDATE ha_task_snapshots SET workspace_revision = workspace_revision + 10 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id='task_hot'",
        [...keys],
      );
      return refreshPgDirtyRelationFreshness(client, scope);
    });
    assert.equal(ownOnly, hotEdges.length);
    assert.equal(await backlog(), 301);

    // Expansion pages take at most 256 backlog refs each and commit; the last page reports nothing left.
    const pages = [];
    for (;;) {
      const page = await transact((client) => backfillPgRelationFreshnessPage(client, scope));
      pages.push(page);
      if (page.done) break;
      assert.ok(page.processed <= 256, `page processed ${page.processed}`);
      assert.ok(pages.length < 8, "backlog drain must converge");
    }
    assert.deepEqual(
      pages.map(({ processed }) => processed),
      [256, 45, 0],
    );
    assert.equal(await backlog(), 0);
    stored = await freshnessOf();
    for (const edge of siblingEdges) assert.equal(stored.get(edge.id), "suspect");
    process.stdout.write(
      `FRESHNESS_MAINTENANCE ${JSON.stringify({ advanced, ownOnly, backlogPages: pages.map(({ processed }) => processed) })}\n`,
    );
  });
});

describe("pg-sync-visibility", () => {
  function attemptAt(revision: number) {
    const id = randomUUID(),
      payloadMarker = `marker_${id}`,
      original = eventAt(revision),
      event = {
        ...original,
        opId: `op_inj_${id}`,
        eventId: `evt_inj_${id}`,
        payload: { ...original.payload, task: { ...original.payload.task, title: payloadMarker } },
      };
    console.log(
      "ATTEMPT_KEY",
      JSON.stringify({
        opId: event.opId,
        eventId: event.eventId,
        payloadMarker,
        intentDigest: `sha256:${sha256Text(JSON.stringify([serializePersistedCanonicalEvent(event)]))}`,
      }),
    );
    return bundle(event);
  }

  let fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>;
  before(async () => {
    fixture = await pgRuntimeFixture();
  });
  after(async () => {
    await strict(fixture, false);
    await fixture.pool.end();
    await fixture.close();
  });

  async function assertBoundedCutLookup(pool: Pool, adminPool: Pool, engine: string): Promise<void> {
    const scope = { tenantId: "cut-cost", projectId: "cut-cost", readers: [], policyEpoch: 1 },
      repoId = "cut-cost";
    await adminPool.query("INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,policy_epoch) VALUES($1,$2,$3,$4)", [
      scope.tenantId,
      scope.projectId,
      repoId,
      scope.policyEpoch,
    ]);
    for (const size of [200, 2000]) {
      await adminPool.query(
        `INSERT INTO ha_command_outcomes(tenant_id,project_id,repo_id,op_id,status,intent_digest,intent_summary,
          recorded_at,member_op_ids,policy_epoch,replication_sequence,rejection_code)
         SELECT tenant_id,project_id,repo_id,'op_'||n,'rejected','fixture','fixture',clock_timestamp(),'{}',
          policy_epoch,n,'rejected' FROM ha_repo_heads CROSS JOIN generate_series(1,43+$4::integer/100)n
         WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.projectId, repoId, size],
      );
      await adminPool.query(
        `INSERT INTO ha_replication_positions(tenant_id,project_id,repo_id,history,sequence,revision,
          head_digest,writer_holder_id,writer_epoch,policy_epoch)
         SELECT tenant_id,project_id,repo_id,replication_history,n,0,'fixture','writer',1,policy_epoch
         FROM ha_repo_heads CROSS JOIN generate_series(1,$4::integer)n
         WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.projectId, repoId, size],
      );
      await withPostgresTransaction(pool, (client) => resolveConfirmedRepoCut(client, scope, repoId), scope, {
        isolationLevel: "repeatable read",
      });
      await adminPool.query("ANALYZE ha_command_outcomes, ha_replication_positions");
      const plans: unknown[] = [],
        tracedPool = tracedPgReads(
          pool,
          plans,
          (sql) =>
            sql.includes("ha_replication_positions") || sql.includes("SELECT EXISTS(SELECT 1 FROM ha_command_outcomes"),
        ),
        cut = await withPostgresTransaction(
          tracedPool,
          (client) => resolveConfirmedRepoCut(client, scope, repoId),
          scope,
          {
            isolationLevel: "repeatable read",
          },
        ),
        scans = explainNodes(plans).filter(
          (node) =>
            node["Relation Name"] === "ha_replication_positions" || node["Relation Name"] === "ha_command_outcomes",
        ),
        rowsRead = scans.reduce(
          (sum, node) =>
            sum +
            (Number(node["Actual Rows"]) +
              Number(node["Rows Removed by Filter"] ?? 0) +
              Number(node["Rows Removed by Index Recheck"] ?? 0)) *
              Number(node["Actual Loops"]),
          0,
        );
      assert.equal(cut?.confirmedSequence, size);
      assert.ok(scans.length > 0, "observe the production replication-tail lookup");
      console.log("CONFIRMED_CUT_COST", JSON.stringify({ engine, node: process.version, size, rowsRead, cut }));
      assert.ok(rowsRead <= 1, `confirmed-cut lookup scanned ${rowsRead} history rows at ${size}`);
    }
  }

  test("hot confirmed-cut lookup stays bounded as replication and outcome history grow", async () => {
    await assertBoundedCutLookup(fixture.pool, fixture.adminPool, "postgres");
  });

  test("SyncRep notice classification does not depend on translated message text", () => {
    assert.equal(isSyncRepWaitInterruptedNotice({ routine: "SyncRepWaitForLSN", message: "同步等待已取消" }), true);
    assert.equal(isSyncRepWaitInterruptedNotice({ file: "syncrep.c", code: "57P01" }), true);
    assert.equal(isSyncRepWaitInterruptedNotice({ code: "01000", message: "canceling synchronous replication" }), true);
    assert.equal(
      isSyncRepWaitInterruptedNotice({ code: "01000", routine: "other", message: "unrelated warning" }),
      false,
    );
  });

  test("a resolved COMMIT with a SyncRep warning neither rolls back nor runs commit work", async () => {
    const queries: string[] = [],
      released: unknown[] = [],
      notices: unknown[] = [],
      client = Object.assign(new EventEmitter(), {
        async query(sql: string) {
          queries.push(sql);
          if (sql === "COMMIT") client.emit("notice", { routine: "SyncRepWaitForLSN", code: "01000" });
          return { rows: [] };
        },
        release(error?: Error) {
          released.push(error);
        },
      }),
      pool = { connect: async () => client } as unknown as Pool;
    let advanced = false;
    await assert.rejects(
      withPostgresTransaction(
        pool,
        async (connection) => {
          afterPostgresCommit(connection, async () => {
            advanced = true;
          });
          return "accepted";
        },
        undefined,
        { onSyncRepInterrupted: (notice) => notices.push(notice) },
      ),
      { code: "sync_rep_wait_canceled" },
    );
    assert.deepEqual(queries, ["BEGIN", "COMMIT"]);
    assert.equal(advanced, false);
    assert.equal(notices.length, 1);
    assert.equal(released.length, 1);
    assert.ok(released[0] instanceof Error);
    assert.equal(client.listenerCount("notice"), 0);
    assert.equal(client.listenerCount("error"), 0);
  });

  test("replay completion discards row-lock WAL without issuing COMMIT", async () => {
    const queries: string[] = [],
      client = Object.assign(new EventEmitter(), {
        async query(sql: string) {
          queries.push(sql);
          return { rows: [] };
        },
        release() {},
      }),
      pool = { connect: async () => client } as unknown as Pool;
    let advanced = false;
    const result = await withPostgresTransaction(
      pool,
      async (connection) => {
        afterPostgresCommit(connection, async () => {
          advanced = true;
        });
        return { replayed: true };
      },
      undefined,
      { rollbackOnly: (value) => value.replayed },
    );
    assert.equal(result.replayed, true);
    assert.deepEqual(queries, ["BEGIN", "ROLLBACK"]);
    assert.equal(advanced, false);
  });

  test("legacy outcome without replication proof stays invisible", { timeout: 60_000 }, async () => {
    const scope = { tenantId: "sync", projectId: "sync", readers: [], policyEpoch: 1 },
      repoId = "sync";
    try {
      await fixture.adminPool.query(
        "INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,policy_epoch) VALUES('sync','sync','sync',1)",
      );
      await executePostgresRead(fixture.pool, scope, "head", { repoId });
      await fixture.adminPool.query(
        `INSERT INTO ha_command_outcomes(tenant_id,project_id,repo_id,op_id,status,intent_digest,intent_summary,
           recorded_at,member_op_ids,policy_epoch) VALUES('sync','sync','sync','op_legacy','accepted_durable',
           'sha256:legacy','legacy',clock_timestamp(),'{}',1)`,
      );
      await fixture.adminPool.query("ALTER SYSTEM SET synchronous_standby_names = '*'");
      await fixture.adminPool.query("SELECT pg_reload_conf()");
      while (
        (await fixture.adminPool.query("SHOW synchronous_standby_names")).rows[0]!.synchronous_standby_names !== "*"
      ) {
        // SHOW is the state probe; the enclosing test owns the hang guard.
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      await withPostgresTransaction(
        fixture.pool,
        (client) => backfillConfirmedLegacyOutcomes(client, scope, repoId),
        scope,
        { isolationLevel: "repeatable read" },
      );
      const result = await executePostgresRead(fixture.pool, scope, "outcome", { repoId, opId: "op_legacy" });
      console.log("LEGACY_NULL_READ", JSON.stringify(result));
      assert.equal(result, null);
      const store = makePostgresTaskEventStore({ pool: fixture.pool, scope, repoId });
      for (const intentDigest of ["sha256:legacy", "sha256:different"] as const)
        await assert.rejects(
          store.execute({
            operation: "reject",
            expectedRevision: 0,
            writerFence: { repoId, holderId: "writer", epoch: 1 },
            rejection: { opId: "op_legacy", intentDigest, summary: "legacy", rejectionCode: "rejected" },
          }),
          { code: "publication_indeterminate" },
        );
      await strict(fixture, false);
      await fixture.adminPool.query("DELETE FROM ha_repo_sync_watermarks WHERE tenant_id='sync' AND repo_id='sync'");
      await executePostgresRead(fixture.pool, scope, "head", { repoId });
      assert.equal(
        (await fixture.adminPool.query("SELECT replication_sequence FROM ha_command_outcomes WHERE op_id='op_legacy'"))
          .rows[0]!.replication_sequence,
        "0",
      );
      assert.ok(await store.execute({ operation: "outcome", opId: "op_legacy" }));
    } finally {
      await fixture.adminPool.query("ALTER SYSTEM RESET synchronous_standby_names");
      await fixture.adminPool.query("SELECT pg_reload_conf()");
    }
  });

  test(
    "interrupted COMMIT fences canonical reads, replication, backups and both previous-version outcomes",
    { timeout: 60_000 },
    async () => {
      const fixture = await pgRuntimeFixture(),
        scope = { tenantId: "fence", projectId: "fence", readers: [], policyEpoch: 1 },
        repoId = "fence",
        fence = { repoId, holderId: "writer", epoch: 1 },
        notices: unknown[] = [],
        store = makePostgresTaskEventStore({
          pool: fixture.pool,
          repoId,
          scope,
          onSyncRepInterrupted: (notice) => notices.push(notice),
        });
      let migrationGrant: Awaited<ReturnType<typeof createMigrationGrant>> | undefined;
      try {
        const owner = (
          await fixture.adminPool.query(
            "SELECT proowner::regrole::text AS owner,prosecdef FROM pg_proc WHERE proname='ha_is_lsn_sync_confirmed'",
          )
        ).rows[0];
        assert.deepEqual(owner, { owner: "ha_schema_owner", prosecdef: true });
        const base = attemptAt(1),
          pending = attemptAt(2);
        await store.append(base, 0, fence);
        const anchor = await withPostgresTransaction(
          fixture.pool,
          (client) => pgReplicationHead(client, scope, repoId),
          scope,
        );
        migrationGrant = await createMigrationGrant(fixture.adminPool, "case-d", [scope]);
        const migration = await openPgMigrationEndpoint({
          pool: fixture.adminPool,
          repoId,
          scope,
          preparedGrant: migrationGrant,
        });
        await strict(fixture, true);
        const writing = store.append(pending, 1, fence);
        const rejected = assert.rejects(writing, { code: "publication_indeterminate" });
        const pid = await blocked(fixture);
        assert.equal(await store.execute({ operation: "outcome", opId: pending.event.opId }), null);
        assert.equal((await store.readHead())?.revision, 1);
        await fixture.adminPool.query("SELECT pg_cancel_backend($1)", [pid]);
        await rejected;
        assert.equal(notices.length, 1);
        assert.deepEqual((notices[0] as { code: string }).code, "01000");
        console.log("SYNCREP_INTERRUPTION", JSON.stringify(notices));

        for (const status of ["accepted_durable", "rejected"] as const) {
          // v_prev omits the new column and ignores NoticeResponse: the database stamps it anyway.
          const client = await fixture.pool.connect(),
            opId = `prev_${status}_${randomUUID()}`;
          try {
            await client.query("BEGIN");
            await client.query(
              "SELECT set_config('ha.tenant_id','fence',true),set_config('ha.project_id','fence',true),set_config('ha.policy_epoch','1',true)",
            );
            await client.query(
              `INSERT INTO ha_command_outcomes(tenant_id,project_id,repo_id,op_id,status,intent_digest,intent_summary,
              rejection_code,recorded_at,member_op_ids,policy_epoch) VALUES('fence','fence','fence',$1,$2,'sha256:prev','prev',
              $3,clock_timestamp(),'{}',1)`,
              [opId, status, status === "rejected" ? "rejected" : null],
            );
            await client.query(
              `INSERT INTO ha_replication_positions(tenant_id,project_id,repo_id,history,sequence,revision,last_op_id,
              head_digest,writer_holder_id,writer_epoch,policy_epoch)
             SELECT 'fence','fence','fence',$1,MAX(sequence)+1,2,$2,'digest','writer',1,1
             FROM ha_replication_positions WHERE tenant_id='fence' AND project_id='fence' AND repo_id='fence'`,
              [anchor.history, opId],
            );
            const committing = client.query("COMMIT");
            await fixture.adminPool.query("SELECT pg_cancel_backend($1)", [await blocked(fixture)]);
            await committing;
          } finally {
            client.release();
          }
          const stamped = (
            await fixture.adminPool.query("SELECT replication_sequence FROM ha_command_outcomes WHERE op_id=$1", [opId])
          ).rows[0];
          assert.ok(Number(stamped.replication_sequence) > anchor.sequence);
          assert.equal(await store.execute({ operation: "outcome", opId }), null);
          await assert.rejects(
            store.execute({
              operation: "reject",
              expectedRevision: 2,
              writerFence: fence,
              rejection: { opId, intentDigest: "sha256:different", summary: "replay", rejectionCode: "rejected" },
            }),
            { code: "publication_indeterminate" },
          );
        }
        const observations: Record<string, unknown> = {};
        for (const operation of ["head", "stream", "batch", "events", "event", "outcome"] as const)
          observations[operation] = await executePostgresRead(fixture.pool, scope, operation, {
            repoId,
            cursor: null,
            maxItems: 10,
            key: "op_id",
            value: pending.event.opId,
            opId: pending.event.opId,
          });
        assert.equal(observations.event, null);
        assert.equal(observations.outcome, null);
        assert.equal(Number((observations.head as { revision: string }).revision), 1);
        assert.equal((observations.stream as { revision: number }).revision, 1);
        assert.equal((observations.batch as { sourceRevision: number }).sourceRevision, 1);
        assert.equal((observations.events as unknown[]).length, 1);
        for (const candidate of [
          pending,
          { ...pending, event: { ...pending.event, occurredAt: "2026-11-14T00:00:00Z" } },
        ])
          await assert.rejects(store.append(candidate, 1, fence), { code: "publication_indeterminate" });
        const replication = await withPostgresTransaction(
          fixture.pool,
          async (client) => ({
            head: await pgReplicationHead(client, scope, repoId),
            page: await pgReplicationPage(client, scope, repoId, anchor, 10),
            outcomes: await pgOutcomes(client, scope, repoId),
          }),
          scope,
          { isolationLevel: "repeatable read" },
        );
        assert.deepEqual(replication.head, anchor);
        assert.deepEqual(replication.page.commits, []);
        assert.equal(replication.page.done, true);
        assert.deepEqual(
          replication.outcomes.map((outcome) => outcome.opId),
          [base.event.opId],
        );
        const directory = path.join(fixture.root, "backup");
        const metadata = await prepareSqlBaseBackup(
          { directory, repoId, storage: { backend: "postgres", connectionString: fixture.connectionString, scope } },
          () => {},
          fixture.pool,
        );
        const ledger = openSqliteEventStore({
          databasePath: path.join(directory, "payload", BASE_BACKUP_ARCHIVE_ROOT, "store/generations/3/ledger.sqlite"),
          repoId,
          generation: 3,
          readOnly: true,
        });
        let backupEvents: string[] = [];
        let backupOutcomes: string[] = [];
        try {
          assert.equal(
            existsSync(
              path.join(directory, "payload", BASE_BACKUP_ARCHIVE_ROOT, "store/generations/3/canonical-seed.json"),
            ),
            false,
          );
          assert.deepEqual(metadata.position, anchor);
          assert.deepEqual(ledger.replicationPosition(), anchor);
          backupEvents = ledger.eventRows().map((row) => row.opId);
          backupOutcomes = ledger.outcomes().map((row) => row.opId);
          assert.deepEqual(backupEvents, [base.event.opId]);
          assert.deepEqual(backupOutcomes, [base.event.opId]);
        } finally {
          ledger.close();
        }
        const caseDExportDir = path.join(fixture.root, "migration-case-d"),
          exported = await migration.export("case-d", { exportDirectory: caseDExportDir }),
          caseDEvents = readFileSync(path.join(caseDExportDir, exported[0]!.files!.events), "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { opId: string }),
          caseDOutcomes = readFileSync(path.join(caseDExportDir, exported[0]!.files!.outcomes), "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { opId: string });
        assert.deepEqual(
          caseDOutcomes.map((row) => row.opId),
          [base.event.opId],
        );
        assert.deepEqual(
          caseDEvents.map((row) => row.opId),
          [base.event.opId],
        );
        console.log(
          "FENCED_SURFACES",
          JSON.stringify({ observations, replication, metadata, backupEvents, backupOutcomes, exported }),
        );
        await strict(fixture, false);
        await fixture.adminPool.query("TRUNCATE ha_repo_sync_watermarks");
        assert.equal((await store.readHead())?.revision, 2);
        const healed = (await fixture.adminPool.query("SELECT * FROM ha_repo_sync_watermarks")).rows;
        assert.equal(healed.length, 1);
        assert.equal(Number(healed[0]!.confirmed_revision), 2);
        assert.equal(Number(healed[0]!.confirmed_sequence), 4);
        console.log("COLD_START_WRITEBACK", JSON.stringify(healed));
        await strict(fixture, true);
        const terminated = attemptAt(3),
          terminating = store.append(terminated, 2, fence),
          terminationRejected = assert.rejects(terminating, { code: "publication_indeterminate" });
        await fixture.adminPool.query("SELECT pg_terminate_backend($1)", [await blocked(fixture)]);
        await terminationRejected;
        assert.equal(await store.execute({ operation: "outcome", opId: terminated.event.opId }), null);
        assert.equal((await store.readHead())?.revision, 2);
      } finally {
        await strict(fixture, false);
        await migrationGrant?.close();
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );

  async function strict(fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>, enabled: boolean) {
    await fixture.adminPool.query(
      enabled ? "ALTER SYSTEM SET synchronous_standby_names = '*'" : "ALTER SYSTEM RESET synchronous_standby_names",
    );
    await fixture.adminPool.query("SELECT pg_reload_conf()");
    while (
      (await fixture.adminPool.query("SHOW synchronous_standby_names")).rows[0]!.synchronous_standby_names !==
      (enabled ? "*" : "")
    ) {
      // SHOW is the state probe; the enclosing test owns the hang guard.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }

  test(
    "prepared migration reads export only the confirmed prefix without a synchronous WAL commit",
    { timeout: 60_000 },
    async () => {
      const scope = { tenantId: "export-gap", projectId: "export-gap", readers: [], policyEpoch: 1 },
        repoId = "export-gap",
        fence = { repoId, holderId: "writer", epoch: 1 };
      let grant: Awaited<ReturnType<typeof createMigrationGrant>> | undefined;
      const backend = createPgStorageBackend({ pool: fixture.pool, scope, repoId });
      try {
        const base = attemptAt(1);
        await backend.eventStore.append(base, 0, fence);
        const baseHead = await backend.eventStore.readHead();
        const baseDocument = docBundle(
          { currentCut: () => canonicalLedgerCut(repoId, baseHead) } as Parameters<typeof docBundle>[0],
          "confirmed document",
          2,
          `op_inj_${randomUUID()}`,
          "docs/confirmed.md",
        );
        await backend.eventStore.append(baseDocument, 1, fence);
        const documentHead = await backend.eventStore.readHead();
        const pending = docBundle(
          { currentCut: () => canonicalLedgerCut(repoId, documentHead) } as Parameters<typeof docBundle>[0],
          "unconfirmed document",
          3,
          `op_inj_${randomUUID()}`,
          "docs/pending.md",
        );
        console.log(
          "ATTEMPT_KEY",
          JSON.stringify({
            opId: pending.event.opId,
            eventId: pending.event.eventId,
            payloadMarker: "unconfirmed document",
            intentDigest: `sha256:${sha256Text(JSON.stringify([serializePersistedCanonicalEvent(pending.event)]))}`,
          }),
        );
        grant = await createMigrationGrant(fixture.adminPool, "export-gap", [scope]);
        const endpoint = await openPgMigrationEndpoint({
          pool: fixture.adminPool,
          repoId,
          scope,
          preparedGrant: grant,
        });
        await assert.rejects(endpoint.export("wrong-run"), { code: "storage_migration_mismatch" });
        await strict(fixture, true);
        // A complete head still receives the full same-dialect and logical projection audits.
        const complete = await endpoint.export("export-gap");
        assert.equal(complete[0]!.cut.revision, 2);
        const writing = backend.eventStore.append(pending, 2, fence),
          rejected = assert.rejects(writing, { code: "publication_indeterminate" });
        await fixture.adminPool.query("SELECT pg_cancel_backend($1)", [await blocked(fixture)]);
        await rejected;
        const exportGapDir = path.join(fixture.root, "migration-export-gap"),
          tuples = await endpoint.export("export-gap", { exportDirectory: exportGapDir }),
          tuple = tuples[0]!,
          exportedEventsText = readFileSync(path.join(exportGapDir, tuple.files!.events), "utf8"),
          exportedOutcomesText = readFileSync(path.join(exportGapDir, tuple.files!.outcomes), "utf8"),
          exportedBlobsText = readFileSync(path.join(exportGapDir, tuple.files!.blobs), "utf8"),
          exportedEvents = exportedEventsText
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { opId: string }),
          exportedOutcomes = exportedOutcomesText
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { opId: string }),
          exportedBlobs = exportedBlobsText
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { sha256: string });
        assert.equal(tuples.length, 1);
        assert.deepEqual(
          exportedEvents.map((row) => row.opId),
          [base.event.opId, baseDocument.event.opId],
        );
        assert.deepEqual(
          exportedOutcomes.map((row) => row.opId).sort(),
          [base.event.opId, baseDocument.event.opId].sort(),
        );
        assert.deepEqual(
          exportedBlobs.map((row) => row.sha256),
          [baseDocument.blobs[0]!.sha256],
        );
        assert.equal(tuple.cut.revision, 2);
        const serialized = `${JSON.stringify(tuple)}\n${exportedEventsText}\n${exportedOutcomesText}\n${exportedBlobsText}`;
        assert.equal(serialized.includes(pending.event.opId), false);
        assert.equal(serialized.includes(pending.blobs[0]!.sha256), false);
        assert.equal(
          (await fixture.adminPool.query("SELECT 1 FROM pg_namespace WHERE nspname LIKE 'ha_replay_%'")).rowCount,
          0,
        );
        console.log("MIGRATION_CONFIRMED_EXPORT", JSON.stringify({ complete, tuples }));
      } finally {
        await strict(fixture, false);
        await backend.projection.close();
        await grant?.close();
      }
    },
  );

  async function blocked(fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>): Promise<number> {
    for (;;) {
      const row = (
        await fixture.adminPool.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE usename='ha_runtime' AND wait_event='SyncRep' AND state='active'",
        )
      ).rows[0];
      if (row) return row.pid;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
});

describe("pg-worker-sync-cut", () => {
  const scope = { tenantId: "s2", projectId: "s2", policyEpoch: 1, readers: [] };
  const shared = (length: number) => new Int32Array(new SharedArrayBuffer(length * 4));
  function worker(
    storage: PostgresStorageBackendConfig,
    repoId: string,
    input: Record<string, unknown>,
    transferList: import("node:worker_threads").Transferable[] = [],
  ) {
    return new Worker(new URL("./pg-sync-worker.fixture.ts", import.meta.url), {
      workerData: { storage, repoId, ...input },
      transferList,
    });
  }
  async function strict(fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>, enabled: boolean) {
    await fixture.adminPool.query(
      enabled ? "ALTER SYSTEM SET synchronous_standby_names = '*'" : "ALTER SYSTEM RESET synchronous_standby_names",
    );
    await fixture.adminPool.query("SELECT pg_reload_conf()");
    while (
      (await fixture.adminPool.query("SHOW synchronous_standby_names")).rows[0]!.synchronous_standby_names !==
      (enabled ? "*" : "")
    ) {
      /* observable configuration barrier */
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
  async function blocked(fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>) {
    for (;;) {
      const result = await fixture.adminPool.query(
        "SELECT pid,wait_event FROM pg_stat_activity WHERE usename='ha_runtime' AND wait_event='SyncRep' AND state='active'",
      );
      if (result.rows.length) return result.rows;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
  const attempts = new Map<string, ReturnType<typeof bundle>>();
  function append(repoId: string, revision: number): PostgresTaskEventStoreRequest & { operation: "append" } {
    const key = `${repoId}:${revision}`;
    let value = attempts.get(key);
    if (!value) {
      const id = randomUUID(),
        original = eventAt(revision),
        payloadMarker = `marker_${id}`;
      value = bundle({
        ...original,
        opId: `op_inj_${id}`,
        eventId: `evt_inj_${id}`,
        payload: { ...original.payload, task: { ...original.payload.task, title: payloadMarker } },
      });
      attempts.set(key, value);
      console.log(
        "S2_ATTEMPT",
        JSON.stringify({
          opId: value.event.opId,
          eventId: value.event.eventId,
          payloadMarker,
          intentDigest: `sha256:${sha256Text(JSON.stringify([serializePersistedCanonicalEvent(value.event)]))}`,
        }),
      );
    }
    return {
      operation: "append",
      bundle: value,
      expectedRevision: revision - 1,
      writerFence: { repoId, holderId: "direct-store", epoch: 1 },
    };
  }

  for (const before of [true, false])
    test(
      `C6${before ? "a" : "b"}: real PG transaction and worker response honor ${before ? "abort" : "commit"} CAS winner`,
      { timeout: 60_000 },
      async () => {
        const fixture = await pgRuntimeFixture(),
          repoId = `cas-${randomUUID()}`,
          storage = { backend: "postgres" as const, connectionString: fixture.connectionString, scope },
          state = shared(3),
          stats = shared(3),
          gate = shared(1),
          ready = shared(3),
          { port1, port2 } = new MessageChannel();
        const host = worker(storage, repoId, { mode: "cas", state, stats, gate, ready, port: port2, before }, [port2]);
        try {
          const [startup] = await once(port1, "message");
          assert.equal(startup.error, undefined);
          const barrier = once(host, "message");
          Atomics.store(state, 2, 1);
          port1.postMessage({ id: 1, op: "canonical", args: [append(repoId, 1)] });
          assert.equal((await barrier)[0].event, "barrier");
          const previous = Atomics.compareExchange(state, 1, 0, -1);
          assert.equal(previous, before ? 0 : 1);
          let detach: { code: string; opId: string } | undefined;
          if (!before) {
            const abort = new AbortController();
            abort.signal.addEventListener("abort", () => {
              assert.equal(Atomics.load(state, 2), 1);
              assert.equal(Atomics.compareExchange(state, 1, 0, -1), 1);
              detach = { code: "publication_indeterminate", opId: append(repoId, 1).bundle.event.opId };
            });
            abort.abort();
            assert.equal(detach?.code, "publication_indeterminate");
          }
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
          const endpoint = {
            terminate() {
              Atomics.add(stats, 2, 1);
              return host.terminate();
            },
          };
          const response = waitForPgQueryWorker(state, port1, 1, 200, endpoint as never, "timeout", {
            rollbackGraceMs: 5000,
          });
          assert.equal(stats[0], before ? 0 : 1);
          assert.equal(stats[1], before ? 1 : 0);
          assert.equal(stats[2], 0);
          assert.equal(state[1], before ? -1 : 1);
          if (before) assert.equal(response.error?.fields?.code, "write_aborted_pre_commit");
          else assert.equal(response.error, undefined);
          const rows = await fixture.adminPool.query("SELECT op_id FROM ha_events WHERE repo_id=$1", [repoId]);
          assert.equal(rows.rowCount, before ? 0 : 1);
          const watermarks = await fixture.adminPool.query(
            "SELECT confirmed_revision FROM ha_repo_sync_watermarks WHERE repo_id=$1",
            [repoId],
          );
          assert.equal(watermarks.rowCount, before ? 0 : 1);
          if (!before) assert.equal(Number(watermarks.rows[0].confirmed_revision), 1);
          console.log(
            before ? "C6A_REAL_PG" : "C6B_REAL_PG",
            JSON.stringify({
              previous,
              state: [...state],
              commitCalls: stats[0],
              rollbackCalls: stats[1],
              terminateCalls: stats[2],
              detach,
              response,
              rows: rows.rows,
              watermarks: watermarks.rows,
            }),
          );
        } finally {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
          const closing = once(host, "message");
          host.postMessage({ operation: "close" });
          await closing;
          port1.close();
          await host.terminate();
          await fixture.pool.end();
          await fixture.close();
        }
      },
    );

  for (const mode of ["product", "bridge"])
    test(
      `C1: independent product readers progress while a ${mode} writer waits in SyncRep`,
      { timeout: 60_000 },
      async () => {
        const fixture = await pgRuntimeFixture(),
          repoId = `c1-${mode}-${randomUUID()}`,
          storage = { backend: "postgres" as const, connectionString: fixture.connectionString, scope },
          stats = shared(3),
          state = shared(3),
          gate = shared(1);
        const backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
        await backend.eventStore.execute(append(repoId, 1));
        const reader = makeTaskEventReader({ repoId, storage }),
          projection = makeDaemonProjectionReader({ repoId, rootDir: fixture.root, storage }),
          fleet = openFleetStorage({ repoId, rootDir: fixture.root, storage });
        const host = worker(storage, repoId, { mode, stats, state, gate });
        try {
          assert.equal((await once(host, "message"))[0].event, "ready");
          const healthyStart = performance.now();
          const healthyBackup = await fleet.startBackup(join(fixture.root, "healthy-backup"), "unused");
          const healthyBackupMs = performance.now() - healthyStart;
          await healthyBackup.complete;
          console.log(
            "C1_HEALTHY_BACKUP_CONTROL",
            JSON.stringify({ mode, healthyBackupMs, metadata: healthyBackup.metadata }),
          );
          await strict(fixture, true);
          const response = once(host, "message");
          host.postMessage(append(repoId, 2));
          const blockedRows = await blocked(fixture),
            blockedAt = performance.now(),
            timings: Record<string, number> = {},
            results: Record<string, unknown> = {};
          const read = <T>(name: string, action: () => T): T => {
            const start = performance.now();
            const result = action();
            timings[name] = performance.now() - start;
            results[name] = result;
            return result;
          };
          assert.equal(read("readHead", () => reader.readHead())!.revision, 1);
          assert.notEqual(
            read("baselineOutcome", () => reader.readCommandOutcome(append(repoId, 1).bundle.event.opId)),
            null,
          );
          assert.equal(
            read("pendingOutcome", () => reader.readCommandOutcome(append(repoId, 2).bundle.event.opId)),
            null,
          );
          const position = fleet.replicationPosition();
          read("replicationPage", () => fleet.replicationCommits(position, 10));
          read("listTasks", () => projection.withSession((q) => q.list({})));
          const backupStart = performance.now(),
            backup = await fleet.startBackup(join(fixture.root, "backup"), "unused");
          timings.startBackup = performance.now() - backupStart;
          results.backup = backup.metadata;
          await backup.complete;
          // The short-deadline bridge signals an actual 1s commit-liveness poll.
          if (mode === "bridge") await Atomics.waitAsync(gate, 0, 0).value;
          const blockedForMs = performance.now() - blockedAt;
          if (mode === "bridge") assert.ok(blockedForMs > 500, `commit polling covered only ${blockedForMs}ms`);
          assert.ok((await blocked(fixture)).length);
          assert.equal(stats[2], 0);
          if (mode === "bridge") assert.equal(state[1], 1);
          console.log(
            "C1_REAL_PRODUCT",
            JSON.stringify({
              mode,
              healthyBackupMs,
              timings,
              results,
              blockedRows,
              blockedForMs,
              state: [...state],
              terminateCalls: stats[2],
            }),
          );
          const backupLimitMs = Math.max(process.platform === "win32" ? 1_500 : 500, healthyBackupMs * 4);
          for (const [name, ms] of Object.entries(timings)) {
            const limitMs = name === "startBackup" ? backupLimitMs : 500;
            assertPerformanceBudget(ms, limitMs, `${name} took ${ms}ms (limit ${limitMs}ms)`);
          }
          await strict(fixture, false);
          assert.equal((await response)[0].error, undefined);
        } finally {
          await strict(fixture, false);
          const closing = once(host, "message");
          host.postMessage({ operation: "close" });
          await closing;
          await host.terminate();
          await reader.drain?.();
          projection.close();
          fleet.close();
          await backend.projection.close();
          await fixture.pool.end();
          await fixture.close();
        }
      },
    );

  test(
    "E3/E8/E9 fail closed per repository and E5 defers Follower before mutating its cut",
    { timeout: 60_000 },
    async () => {
      const fixture = await pgRuntimeFixture(),
        repoId = "dirty",
        storage = { backend: "postgres" as const, connectionString: fixture.connectionString, scope };
      const backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
      const cleanScope = { ...scope, tenantId: "clean", projectId: "clean" },
        clean = createPgStorageBackend({ pool: fixture.pool, repoId: "clean", scope: cleanScope });
      const rootDir = join(fixture.root, "worktree");
      mkdirSync(rootDir);
      await backend.eventStore.execute(append(repoId, 1));
      await clean.eventStore.execute(append("clean", 1));
      const store = makeTaskEventStore({ repoId, storage, rootDir });
      const reader = makeTaskEventReader({ repoId, storage });
      const projection = makeDaemonProjectionReader({ repoId, storage, rootDir });
      const cleanReader = makeDaemonProjectionReader({
        repoId: "clean",
        storage: { ...storage, scope: cleanScope },
        rootDir,
      });
      try {
        await store.settlePendingMaterialization!();
        const baseline = store.followerStatus!();
        console.log("S2_FOLLOWER_BASELINE", JSON.stringify({ baseline, health: store.materializationHealth?.() }));
        assert.equal(Object.hasOwn(baseline, "git"), false);
        assert.equal(baseline.worktree.status, "verified");
        assert.equal(baseline.worktree.cut?.revision, 1);
        await backend.eventStore.execute(append(repoId, 2));
        // A visible, unconfirmed tail is a fixture state. S1 separately tests the cancelled-COMMIT injection.
        await fixture.adminPool.query(
          "UPDATE ha_repo_sync_watermarks SET confirmed_revision=1,confirmed_sequence=1 WHERE repo_id=$1",
          [repoId],
        );
        await strict(fixture, true);
        assert.throws(() => projection.withSession((q) => q.list({})), { code: "sync_replication_unconfirmed" });
        assert.throws(() => reader.readEntityDeclarations!({ kind: "task" }), { code: "sync_replication_unconfirmed" });
        await assert.rejects(backend.projection.readOperation(append(repoId, 2).bundle.event.opId), {
          code: "sync_replication_unconfirmed",
        });
        assert.ok(cleanReader.withSession((q) => q.list({})));
        await store.settlePendingMaterialization!();
        const deferred = store.followerStatus!();
        assert.equal(deferred.worktree.status, "pending");
        assert.equal(deferred.worktree.reason, "sync_replication_unconfirmed");
        assert.deepEqual(deferred.worktree.cut, baseline.worktree.cut);
        assert.equal(deferred.worktree.cut?.revision, 1);
        console.log(
          "S2_PROJECTION_CUT",
          JSON.stringify({ baseline, deferred, cleanTasks: cleanReader.withSession((q) => q.list({})) }),
        );
        await strict(fixture, false);
        assert.ok(projection.withSession((q) => q.list({})));
        await store.settlePendingMaterialization!();
        assert.equal(store.followerStatus!().worktree.status, "verified");
        assert.equal(store.followerStatus!().worktree.cut?.revision, 2);
        await fixture.adminPool.query("DELETE FROM ha_repo_sync_watermarks WHERE repo_id=$1", [repoId]);
        assert.ok(
          projection.withSession((q) => q.list({})),
          "a cold read session must register and flush the real owner's commit work",
        );
        const healed = await fixture.adminPool.query(
          "SELECT confirmed_revision FROM ha_repo_sync_watermarks WHERE repo_id=$1",
          [repoId],
        );
        assert.equal(Number(healed.rows[0].confirmed_revision), 2);
      } finally {
        await strict(fixture, false);
        await reader.drain?.();
        projection.close();
        cleanReader.close();
        await store.drain();
        await backend.projection.close();
        await clean.projection.close();
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );

  test(
    "F1: cold reader retains its legacy maintenance COMMIT across a read deadline",
    { timeout: 60_000 },
    async () => {
      const fixture = await pgRuntimeFixture(),
        repoId = `cold-${randomUUID()}`,
        storage = { backend: "postgres" as const, connectionString: fixture.connectionString, scope },
        state = shared(3),
        stats = shared(3),
        gate = shared(1),
        backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
      await backend.eventStore.execute(append(repoId, 1));
      await fixture.adminPool.query("UPDATE ha_command_outcomes SET replication_sequence=NULL WHERE repo_id=$1", [
        repoId,
      ]);
      await fixture.adminPool.query("DELETE FROM ha_repo_sync_watermarks WHERE repo_id=$1", [repoId]);
      const { port1, port2 } = new MessageChannel();
      const host = worker(storage, repoId, { mode: "cold-read", state, stats, gate, controlPort: port2 }, [port2]);
      try {
        assert.equal((await once(host, "message"))[0].event, "ready");
        const snapshot = once(port1, "message");
        host.postMessage({ operation: "cold-read" });
        assert.deepEqual((await snapshot)[0], { event: "cold-snapshot", hasNull: true });
        // The reader has proved its snapshot, but has not committed or run maintenance yet.
        await strict(fixture, true);
        const progress = once(host, "message");
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        const message = (await progress)[0];
        console.log("F1_READ_PROGRESS", JSON.stringify({ message, state: [...state], stats: [...stats] }));
        assert.equal(message.event, "poll", "the read deadline must retain the worker through maintenance SyncRep");
        assert.equal(state[1], 1);
        assert.equal(stats[2], 0);
        assert.ok((await blocked(fixture)).length);
        assert.equal(
          (await fixture.adminPool.query("SELECT * FROM ha_repo_sync_watermarks WHERE repo_id=$1", [repoId])).rowCount,
          0,
        );
        const completed = once(host, "message");
        await strict(fixture, false);
        const result = (await completed)[0];
        assert.equal(result.event, "result");
        assert.equal(result.error, undefined);
        assert.equal(stats[0], 2, "read owner and legacy maintenance both committed");
        assert.equal(stats[1], 0);
        assert.equal(stats[2], 0);
        const outcomes = await fixture.adminPool.query(
          "SELECT replication_sequence FROM ha_command_outcomes WHERE repo_id=$1",
          [repoId],
        );
        assert.equal(Number(outcomes.rows[0].replication_sequence), 1);
        const watermarks = await fixture.adminPool.query(
          "SELECT confirmed_revision FROM ha_repo_sync_watermarks WHERE repo_id=$1",
          [repoId],
        );
        assert.equal(Number(watermarks.rows[0].confirmed_revision), 1);
        console.log(
          "F1_READ_COMMITTED",
          JSON.stringify({
            state: [...state],
            stats: [...stats],
            outcomes: outcomes.rows,
            watermarks: watermarks.rows,
          }),
        );
      } finally {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        await strict(fixture, false);
        const closing = once(host, "message");
        host.postMessage({ operation: "close" });
        await closing;
        await host.terminate();
        port1.close();
        await backend.projection.close();
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );
});
