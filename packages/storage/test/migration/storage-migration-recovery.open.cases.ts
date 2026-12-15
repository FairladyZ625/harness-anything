// Consolidated test case bodies from packages/storage/test/migration/storage-migration-open.integration.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PoolClient } from "pg";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  compileDecisionWrite,
  renderDecisionDocument,
  type DecisionDocumentState,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import {
  MIGRATION_DOCUMENT_POLICY_ID,
  MIGRATION_IMPORT_SOURCE,
  migrationImportWritePlan,
  type MigrationImportEventV1,
} from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import { compileEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import {
  presetSnapshotUpgradeWritePlan,
  type PresetSnapshotUpgradeEventV1,
} from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import {
  taskBootstrapWritePlan,
  type TaskBootstrapEventV1,
} from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import {
  applyTransition,
  emptyTaskLifecycleSnapshot,
  normalizeTaskLifecycleCommand,
  type TaskLifecycleSnapshot,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import {
  createTaskEvent,
  supersededTaskState,
  type TaskMutationEvent,
} from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { sha256Text, stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { ensurePgProjectionSchema, PG_PROJECTION_AUDIT_TABLES } from "../../src/pg/pg-projection-schema.ts";
import { readPgProjectionStoredRows } from "../../src/pg/pg-projection-stored-rows.ts";
import { materializePgProjectionEvent, rebuildPgProjectionStream } from "../../src/pg/pg-task-event-materialize.ts";
import { POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS } from "../../src/postgres/event-ledger-schema.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { openStorageMigrationEndpoint, runStorageMigration } from "../../src/migration/open.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { loadPgMigrationManifest } from "../../src/migration/postgres-import.ts";
import { openSqliteMigrationEndpoint } from "../../src/migration/sqlite-endpoint.ts";
import { migrationBlobPath } from "../../src/migration/stream-files.ts";
import type { StorageMigrationManifest } from "../../src/migration/types.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { bundle, eventAt, initRepo } from "../store/task-event-store.fixtures.ts";
import { startManagedPostgresFixture } from "../postgres/managed-postgres.fixture.ts";
import { pgRuntimeFixture } from "../postgres/pg-runtime.fixture.ts";
import { emptyCompletionContract } from "../../../kernel/test/domain/completion.fixtures.ts";
import { assertPgMigrationResumeSkipAndDefaultSummary } from "../postgres/pg-rebuild-optimization-parity.fixture.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createStorageMigrationOpenCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  let case2!: Wave15CaseFn;
  let case3!: Wave15CaseFn;
  let case4!: Wave15CaseFn;

  case0 = async () => {
    const fixture = await pgRuntimeFixture();
    let trapHits = 0;
    const trap = createServer((socket) => {
      trapHits++;
      socket.destroy();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        trap.once("error", reject);
        trap.listen(0, "127.0.0.1", () => resolve());
      });
      const trapPort = (trap.address() as AddressInfo).port;
      const repoId = "migration-direct-entry";
      const scope = { tenantId: "tenant-direct", projectId: "project-direct", readers: [], policyEpoch: 0 };

      await createPgStorageBackend({ pool: fixture.pool, repoId, scope }).eventStore.append(bundle(eventAt(1)), 0, {
        repoId,
        holderId: "seed",
        epoch: 1,
      });

      const endpoint = await openStorageMigrationEndpoint(repoId, {
        storage: {
          backend: "postgres",
          connectionString: `postgres://ha_runtime:unused@127.0.0.1:${trapPort}/postgres`,
          authorityConnectionString: fixture.managementConnectionString,
          scope,
        },
      });
      try {
        const tuples = await endpoint.export("direct-entry-run");
        assert.equal(tuples.length, 1);
        assert.equal(tuples[0]!.counts.events, 1);
        assert.equal(
          trapHits,
          0,
          "migration endpoint must connect via authorityConnectionString, not connectionString",
        );
      } finally {
        await endpoint.close();
      }

      // Without authorityConnectionString, the entry falls back to connectionString (here the restricted runtime role).
      await assert.rejects(
        openStorageMigrationEndpoint(repoId, {
          storage: {
            backend: "postgres",
            connectionString: fixture.connectionString,
            scope,
          },
        }),
        { code: "42501" },
      );
    } finally {
      await new Promise<void>((resolve) => trap.close(() => resolve()));
      await fixture.pool.end();
      await fixture.close();
    }
  };

  const legacyDecisionActor = { principal: { personId: "person-migration" }, executor: null };

  function legacyMigratedProposedDecisionEvent(decisionId: string, revision: number) {
    const full: DecisionDocumentState = {
        decisionId,
        state: "proposed",
        title: "Historical proposed decision without review arrays",
        question: "Does cold migration replay historical proposed decisions?",
        riskTier: "medium",
        urgency: "medium",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["storage"], productLines: [] },
        proposer: legacyDecisionActor,
        arbiter: null,
        proposedAt: "2026-07-11T00:00:00.000Z",
        decidedAt: null,
        workspaceRevision: revision,
        chosen: [{ id: "CH1", text: "Keep compatibility with early migration imports." }],
        rejected: [{ id: "RJ1", text: "Crash on missing review arrays.", whyNot: "Blocks storage cutover." }],
        claims: [{ id: "CL1", text: "Replay succeeds with zero witness drift.", loadBearing: true, fulfillment: null }],
        relations: [],
        provenance: [],
        judgmentConsents: [],
        reviews: [],
        reviewResponses: [],
        reviewOverrides: [],
      },
      body = renderDecisionDocument(full, null, "\n# Historical Decision\n\nLegacy proposed proposal prose.\n"),
      bytes = Buffer.from(body, "utf8"),
      sha256 = sha256Text(body),
      { reviews: _reviews, reviewResponses: _responses, reviewOverrides: _overrides, ...withoutReviewArrays } = full,
      event: MigrationImportEventV1 = {
        schema: "migration-import-event/v1",
        eventId: `evt-migrated-${decisionId}`,
        workspaceRevision: revision,
        opId: `op-migrated-${decisionId}`,
        type: "entity_migrated",
        actor: legacyDecisionActor,
        source: MIGRATION_IMPORT_SOURCE,
        occurredAt: "2026-07-11T00:00:00.000Z",
        payload: {
          migratedFrom: decisionId,
          generation: "v0",
          entity: {
            kind: "decision",
            decision: withoutReviewArrays as unknown as DecisionDocumentState,
            documentClaim: {
              path: `decisions/decision-${decisionId}/decision.md`,
              sha256,
              size: bytes.byteLength,
              mediaType: "text/markdown",
              policyId: MIGRATION_DOCUMENT_POLICY_ID,
            },
          },
        },
      };
    return {
      event,
      plan: migrationImportWritePlan(event),
      blobs: [{ sha256, size: bytes.byteLength, mediaType: "text/markdown", body }],
      body,
      bytes,
      sha256,
    };
  }

  case1 = async () => {
    const fixture = await startManagedPostgresFixture(),
      root = mkdtempSync(path.join(tmpdir(), "ha-pg-mig-legacy-dec-")),
      sourceRoot = path.join(root, "source"),
      repoId = "legacy-decision-migration",
      scope = { tenantId: "legacy-tenant", projectId: "legacy-project", readers: [], policyEpoch: 0 };
    let source: ReturnType<typeof openSqliteMigrationEndpoint> | undefined;
    try {
      await withPostgresTransaction(fixture.adminPool, async (client) => {
        for (const sql of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await client.query(sql);
        await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
      });
      mkdirSync(sourceRoot, { recursive: true });
      initRepo(sourceRoot);
      const writer = makeTaskEventStore({ repoId, rootDir: sourceRoot }),
        legacy = legacyMigratedProposedDecisionEvent("dec_mrggiyg0", 1);
      writer.append({ event: legacy.event, plan: legacy.plan, blobs: legacy.blobs });
      await writer.drain();

      source = openSqliteMigrationEndpoint({ rootDir: sourceRoot, repoId, scope });
      const pg = await openPgMigrationEndpoint({ pool: fixture.adminPool, repoId, scope }),
        before = await source.export("legacy-dec-run"),
        exportDir = path.join(root, "export"),
        receipt = await migrateStorage({
          repoId,
          runId: "legacy-dec-run",
          source,
          target: pg,
          exportDirectory: exportDir,
        });
      assert.equal(receipt.phase, "target_activated");
      assert.deepEqual(await pg.export("legacy-dec-run"), before);

      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          const decisionRow = (
              await client.query<{
                value: Record<string, unknown>;
                search_ready: boolean;
                review_summary: { review: { readiness: { ready: boolean } } } | null;
              }>(
                "SELECT value, search_ready, review_summary FROM ha_decisions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id=$4",
                [scope.tenantId, scope.projectId, scope.policyEpoch, "dec_mrggiyg0"],
              )
            ).rows[0]!,
            statusRow = (
              await client.query<{ scalar_pending: string; search_pending: string }>(
                "SELECT scalar_pending, search_pending FROM ha_decision_read_status WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
                [scope.tenantId, scope.projectId, scope.policyEpoch],
              )
            ).rows[0]!;
          assert.deepEqual(decisionRow.value.reviews, []);
          assert.deepEqual(decisionRow.value.reviewResponses, []);
          assert.deepEqual(decisionRow.value.reviewOverrides, []);
          assert.equal(decisionRow.search_ready, true);
          assert.equal(decisionRow.review_summary?.review.readiness.ready, true);
          assert.equal(Number(statusRow.scalar_pending), 0);
          assert.equal(Number(statusRow.search_pending), 0);
        },
        scope,
      );

      const manifest = JSON.parse(
          readFileSync(path.join(exportDir, "manifest.json"), "utf8"),
        ) as StorageMigrationManifest,
        blobFile = migrationBlobPath(exportDir, manifest.tuples[0]!.files!.blobDirectory, legacy.sha256),
        original = readFileSync(blobFile),
        tampered = Buffer.from(original);
      tampered[0] = tampered[0]! ^ 0xff;
      writeFileSync(blobFile, tampered);
      try {
        await assert.rejects(
          loadPgMigrationManifest({
            pool: fixture.adminPool,
            repoId,
            manifest,
            exportDirectory: exportDir,
            authority: async () => undefined,
          }),
          { code: "storage_migration_mismatch" },
        );
      } finally {
        writeFileSync(blobFile, original);
      }
    } finally {
      await source?.close();
      await fixture.close();
      removeTempRepository(root);
    }
  };

  case2 = async () => {
    const fixture = await startManagedPostgresFixture(),
      incScope = { tenantId: "eq-tenant-inc", projectId: "eq-project", readers: [], policyEpoch: 0 },
      rebScope = { tenantId: "eq-tenant-reb", projectId: "eq-project", readers: [], policyEpoch: 0 };
    try {
      await withPostgresTransaction(fixture.adminPool, async (client) => {
        for (const sql of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await client.query(sql);
        await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
      });

      const legacy = legacyMigratedProposedDecisionEvent("dec_LEGACY_EQ", 1),
        blobs = new Map<string, Uint8Array>([[legacy.sha256, legacy.bytes]]),
        events: PersistedCanonicalEventV1[] = [legacy.event];

      const proposed = compileDecisionWrite({
        decisionReviewRequirement: "off",
        currentDecision: null,
        currentRelations: [],
        currentDocument: null,
        event: {
          schema: "decision-event/v1",
          eventId: "evt-prop-eq",
          workspaceRevision: 2,
          opId: "op-prop-eq",
          decisionId: "dec_MULTI_EQ",
          type: "decision_proposed",
          actor: legacyDecisionActor,
          source: "local",
          occurredAt: "2026-08-01T00:00:00.000Z",
          payload: {
            title: "Initial Alpha Title",
            question: "Does deferred refresh match incremental replay?",
            riskTier: "medium",
            urgency: "medium",
            vertical: "software/coding",
            preset: "standard-task",
            decisionClass: "ordinary",
            appliesTo: { modules: ["storage"], productLines: [] },
            chosen: [{ id: "CH1", text: "Defer decision search refresh." }],
            rejected: [{ id: "RJ1", text: "Per-event position rewrite.", whyNot: "Too slow." }],
            claims: [{ id: "CL1", text: "100% parity.", loadBearing: true }],
            fulfillments: [],
            relations: [],
            provenance: [],
            body: "\n# Alpha Body\n\nAlphaUniqueToken\n",
          },
        },
      });
      events.push(proposed.event);
      for (const b of proposed.blobs) blobs.set(b.sha256, Buffer.from(b.body, "utf8"));

      let currentDecision: DecisionDocumentState = {
          decisionId: "dec_MULTI_EQ",
          state: "proposed",
          title: "Initial Alpha Title",
          question: "Does deferred refresh match incremental replay?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["storage"], productLines: [] },
          proposer: legacyDecisionActor,
          arbiter: null,
          proposedAt: "2026-08-01T00:00:00.000Z",
          decidedAt: null,
          workspaceRevision: 2,
          chosen: [{ id: "CH1", text: "Defer decision search refresh." }],
          rejected: [{ id: "RJ1", text: "Per-event position rewrite.", whyNot: "Too slow." }],
          claims: [{ id: "CL1", text: "100% parity.", loadBearing: true, fulfillment: null }],
          relations: [],
          provenance: [],
          judgmentConsents: [],
          reviews: [],
          reviewResponses: [],
          reviewOverrides: [],
        },
        currentDoc = { blobSha256: proposed.blobs[0]!.sha256, body: proposed.body };

      for (const [index, label] of ["Beta", "Gamma", "FinalDelta"].entries()) {
        const rev = 3 + index,
          amended = compileDecisionWrite({
            decisionReviewRequirement: "off",
            currentDecision,
            currentRelations: [],
            currentDocument: currentDoc,
            event: {
              schema: "decision-event/v1",
              eventId: `evt-amend-${label}`,
              workspaceRevision: rev,
              opId: `op-amend-${label}`,
              decisionId: "dec_MULTI_EQ",
              type: "decision_amended",
              actor: legacyDecisionActor,
              source: "local",
              occurredAt: `2026-08-0${index + 2}T00:00:00.000Z`,
              payload: {
                fields: ["title", "body"],
                reason: `Edit ${label}`,
                next: {
                  title: `${label} Decision Title`,
                  decisionClass: currentDecision.decisionClass,
                  appliesTo: currentDecision.appliesTo,
                  chosen: currentDecision.chosen,
                  rejected: currentDecision.rejected,
                  claims: currentDecision.claims,
                },
                body: `\n# ${label} Body\n\n${label}UniqueToken\n`,
              },
            },
          });
        events.push(amended.event);
        for (const b of amended.blobs) blobs.set(b.sha256, Buffer.from(b.body, "utf8"));
        currentDecision = {
          ...currentDecision,
          title: `${label} Decision Title`,
          workspaceRevision: rev,
          amendments: [...(currentDecision.amendments ?? []), amended.event.payload.amendment],
          contentPins: [...(currentDecision.contentPins ?? []), amended.event.payload.contentPin],
        };
        currentDoc = { blobSha256: amended.blobs[0]!.sha256, body: amended.body };
      }

      const seedBlobsAndHeads = async (client: PoolClient, scope: typeof incScope) => {
        await client.query(
          "INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,policy_epoch) VALUES($1,$2,'eq-repo',0) ON CONFLICT DO NOTHING",
          [scope.tenantId, scope.projectId],
        );
        for (const [sha256, bytes] of blobs) {
          await client.query(
            "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,'{}',0) ON CONFLICT DO NOTHING",
            [scope.tenantId, scope.projectId, sha256, bytes.byteLength, Buffer.from(bytes)],
          );
        }
        await client.query(
          "INSERT INTO ha_document_heads(tenant_id,project_id,repo_id,path,sha256,size,node_kind,revision,readers,policy_epoch) VALUES($1,$2,'eq-repo',$3,$4,$5,'file',1,'{}',0),($1,$2,'eq-repo',$6,$7,$8,'file',5,'{}',0)",
          [
            scope.tenantId,
            scope.projectId,
            "decisions/decision-dec_LEGACY_EQ/decision.md",
            legacy.sha256,
            legacy.bytes.byteLength,
            "decisions/decision-dec_MULTI_EQ/decision.md",
            currentDoc.blobSha256,
            Buffer.byteLength(currentDoc.body, "utf8"),
          ],
        );
      };

      let incPositionDeletes = 0;
      const incTables: Record<string, unknown[]> = {};
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await seedBlobsAndHeads(client, incScope);
          const rawQuery = client.query.bind(client);
          client.query = ((sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string" && sql.includes("DELETE FROM ha_decision_positions")) incPositionDeletes++;
            return (rawQuery as (...args: unknown[]) => unknown)(sql, ...rest);
          }) as PoolClient["query"];
          try {
            for (const event of events) {
              await materializePgProjectionEvent(client, incScope, {
                event,
                sourceRevision: event.workspaceRevision,
                sourceHeadRevision: 5,
                readContentBlob: (sha) => blobs.get(sha) ?? null,
              });
            }
          } finally {
            client.query = rawQuery as PoolClient["query"];
          }
          for (const table of PG_PROJECTION_AUDIT_TABLES) {
            incTables[table] = (
              await readPgProjectionStoredRows(client, table, incScope, {
                excludeColumns: ["tenant_id", "updated_at", "state_digest"],
              })
            ).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
          }
        },
        incScope,
      );

      let rebPositionDeletes = 0,
        rebDecisionBulkUpdates = 0,
        rebDecisionStatusInits = 0,
        rebMetaUpserts = 0;
      const rebTables: Record<string, unknown[]> = {};
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await seedBlobsAndHeads(client, rebScope);
          const rawQuery = client.query.bind(client);
          client.query = ((sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string") {
              if (sql.includes("DELETE FROM ha_decision_positions") && sql.includes("decision_id"))
                rebPositionDeletes++;
              if (sql.includes("UPDATE ha_decisions") && sql.includes("jsonb_to_recordset")) rebDecisionBulkUpdates++;
              if (sql.includes("INSERT INTO ha_decision_read_status")) rebDecisionStatusInits++;
              if (sql.includes("INSERT INTO ha_projection_meta")) rebMetaUpserts++;
            }
            return (rawQuery as (...args: unknown[]) => unknown)(sql, ...rest);
          }) as PoolClient["query"];
          try {
            async function* batches() {
              yield { events };
            }
            await rebuildPgProjectionStream(client, rebScope, {
              batches: batches(),
              sourceRevision: 5,
              readContentBlob: (sha) => blobs.get(sha) ?? null,
            });
          } finally {
            client.query = rawQuery as PoolClient["query"];
          }
          for (const table of PG_PROJECTION_AUDIT_TABLES) {
            rebTables[table] = (
              await readPgProjectionStoredRows(client, table, rebScope, {
                excludeColumns: ["tenant_id", "updated_at", "state_digest"],
              })
            ).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
          }
        },
        rebScope,
      );

      assert.equal(incPositionDeletes, 5);
      assert.equal(rebPositionDeletes, 0);
      assert.equal(rebDecisionBulkUpdates, 1);
      assert.equal(rebDecisionStatusInits, 1);
      assert.equal(rebMetaUpserts, 1);

      assert.deepEqual(rebTables, incTables);
      assert.equal(
        (rebTables.ha_projection_meta![0] as { entity_declaration_watermark: number }).entity_declaration_watermark,
        5,
      );
    } finally {
      await fixture.close();
    }
  };

  case3 = async () => {
    const fixture = await pgRuntimeFixture(),
      root = mkdtempSync(path.join(tmpdir(), "ha-pg-mig-preset-upgrade-")),
      sourceRoot = path.join(root, "source"),
      repoId = "preset-upgrade-migration",
      migScope = { tenantId: "preset-mig-tenant", projectId: "preset-mig-project", readers: [], policyEpoch: 0 },
      incScope = { tenantId: "preset-inc-tenant", projectId: "preset-eq-project", readers: [], policyEpoch: 0 },
      rebScope = { tenantId: "preset-reb-tenant", projectId: "preset-eq-project", readers: [], policyEpoch: 0 };
    const owner = { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "codex" } },
      pinner = { principal: { personId: "person-pinner" }, executor: null },
      upgrader = { principal: { personId: "person-upgrader" }, executor: null };
    try {
      mkdirSync(sourceRoot, { recursive: true });
      initRepo(sourceRoot);
      const writer = makeTaskEventStore({ repoId, rootDir: sourceRoot }),
        blobs = new Map<string, Uint8Array>(),
        events: PersistedCanonicalEventV1[] = [];

      const addBlob = (body: string) => {
        const bytes = Buffer.from(body, "utf8"),
          sha256 = sha256Text(body);
        blobs.set(sha256, bytes);
        return { sha256, size: bytes.byteLength, mediaType: "application/json" as const, body };
      };
      const makePresetSnapshot = (
        presetId: string,
        profileId: string,
        completionGateIds: readonly string[],
        extras: Record<string, unknown> = {},
      ) => {
        const base = {
            schema: "preset-snapshot/v1",
            identity: { id: presetId, version: "1" },
            profile: { id: profileId, completionGateIds, ...extras },
          },
          digest = `sha256:${sha256Text(stableStringify(base))}` as const,
          blob = addBlob(`${stableStringify({ ...base, digest })}\n`);
        return {
          digest,
          claim: { digest, sha256: blob.sha256, size: blob.size, mediaType: blob.mediaType },
          blob,
        };
      };
      const makeContractClaim = (taskId: string, slug: string, digest: string) => {
        const blob = addBlob(
          `${stableStringify({ schema: "task-contract/v1", taskId, presetSnapshotDigest: digest })}\n`,
        );
        return {
          claim: {
            path: `tasks/${taskId}-${slug}/task-contract.json`,
            sha256: blob.sha256,
            size: blob.size,
            mediaType: blob.mediaType,
            owner: "machine" as const,
            policyId: "typed-machine-writer/v1" as const,
          },
          blob,
        };
      };

      const snapV1 = makePresetSnapshot("standard-task", "baseline", [], {
          closeoutOverrides: { review: false },
          archiveOnComplete: true,
        }),
        snapV2 = makePresetSnapshot("standard-task", "baseline", ["ci"]),
        snapDocs = makePresetSnapshot("docs-task", "strict", ["docs-check"], {
          closeoutOverrides: { review: true },
          archiveOnComplete: false,
        });

      let rev = 0;
      const nextStamp = (prefix: string) => {
        rev += 1;
        return {
          workspaceRevision: rev,
          eventId: `evt-${prefix}-${rev}`,
          opId: `op-${prefix}-${rev}`,
          occurredAt: `2026-09-10T00:${String(Math.floor(rev / 60)).padStart(2, "0")}:${String(rev % 60).padStart(2, "0")}.000Z`,
        };
      };
      const appendRecorded = (entry: {
        readonly event: PersistedCanonicalEventV1;
        readonly plan: Parameters<typeof writer.append>[0]["plan"];
        readonly blobs?: Parameters<typeof writer.append>[0]["blobs"];
      }) => {
        writer.append(entry);
        events.push(entry.event);
      };

      const makeTask = (
        taskId: string,
        title: string,
        slug: string,
        snap: typeof snapV1,
        extra: Record<string, unknown> = {},
      ) => ({
        schema: "task/v2" as const,
        contractVersion: 1 as const,
        taskId,
        title,
        taskClass: "standard" as const,
        status: "active" as const,
        currentNode: "implementation" as const,
        iteration: 0,
        graph: REPLAY_TASK_GRAPH,
        completionGateIds: [],
        presetSnapshotDigest: snap.digest,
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
          slug,
          surfaces: [],
          urgency: null,
          verticalId: "software/coding",
          workKind: null,
        },
        ...extra,
      });

      // Task A: bootstrap -> pin -> start -> submit -> preset_snapshot_upgraded -> submit amendment.
      const taskAId = "task_upgrade_amend",
        taskAInitial = makeTask(taskAId, "Upgrade then amend", "upgrade-amend", snapV1, {
          closeoutOverrides: { review: false },
          archiveOnComplete: true,
        }),
        taskAContractV1 = makeContractClaim(taskAId, "upgrade-amend", snapV1.digest),
        bootA: TaskBootstrapEventV1 = {
          schema: "task-bootstrap-event/v1",
          ...nextStamp("boot-a"),
          taskId: taskAId,
          type: "task_bootstrapped",
          actor: owner,
          source: "local",
          payload: {
            task: taskAInitial,
            presetSnapshotClaim: snapV1.claim,
            initialDocumentClaims: [taskAContractV1.claim],
          },
        };
      appendRecorded({ event: bootA, plan: taskBootstrapWritePlan(bootA), blobs: [snapV1.blob, taskAContractV1.blob] });

      const pinStamp = nextStamp("pin-a"),
        pinA = compileEntityPinEvent({
          entityRef: `task/${taskAId}`,
          pinned: true,
          ...pinStamp,
          actor: pinner,
          source: "local",
        });
      appendRecorded(pinA);

      let snapA: TaskLifecycleSnapshot = {
        ...emptyTaskLifecycleSnapshot(bootA.workspaceRevision),
        task: { ...taskAInitial, pinned: true },
      };
      const completionContractV1 = {
        ...emptyCompletionContract,
        presetSnapshotDigest: snapV1.digest,
        closeoutGates: { review: true, consent: true, factDisposition: true },
      };
      const { opId: _startOp, ...startStamp } = nextStamp("start-a"),
        started = applyTransition(
          snapA,
          {
            ...normalizeTaskLifecycleCommand(
              { workspaceId: "ws-1", actor: owner, source: "local", expectedRevision: snapA.revision },
              { type: "StartExecution", taskId: taskAId, executionId: "exec-a-1" },
            ),
            ...startStamp,
          },
          {
            actorBinding: owner,
            deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
            reservation: {
              taskId: taskAId,
              executionId: "exec-a-1",
              expiresAt: "2026-09-10T02:00:00.000Z",
              ttlMs: 1_800_000,
              previousHolder: null,
              reason: "initial_claim",
              version: 0,
            },
          },
        );
      snapA = started.snapshot;
      appendRecorded(bundle(started.event));

      const { opId: _submitOp, ...submitStamp } = nextStamp("submit-a"),
        submitted = applyTransition(
          snapA,
          {
            ...normalizeTaskLifecycleCommand(
              { workspaceId: "ws-1", actor: owner, source: "local", expectedRevision: snapA.revision },
              {
                type: "SubmitExecution",
                taskId: taskAId,
                executionId: "exec-a-1",
                submission: {
                  completionClaim: "initial cut",
                  deliverables: [],
                  outputs: [],
                  verificationNotes: ["tests"],
                  knownGaps: [],
                  residualRisks: [],
                  commitSha: "a".repeat(40),
                  completionContract: completionContractV1,
                },
              },
            ),
            ...submitStamp,
          },
          { actorBinding: owner, leaseVersion: 0, sessionDisposition: "complete" },
        );
      snapA = submitted.snapshot;
      appendRecorded(bundle(submitted.event));

      const { closeoutOverrides: _dropCo, archiveOnComplete: _dropArch, ...taskABaseForV2 } = snapA.task!,
        taskAUpgraded = {
          ...taskABaseForV2,
          completionGateIds: ["ci"],
          presetSnapshotDigest: snapV2.digest,
        },
        taskAContractV2 = makeContractClaim(taskAId, "upgrade-amend", snapV2.digest),
        upgradeA: PresetSnapshotUpgradeEventV1 = {
          schema: "preset-snapshot-upgrade-event/v1",
          ...nextStamp("upgrade-a"),
          taskId: taskAId,
          type: "preset_snapshot_upgraded",
          actor: upgrader,
          source: "local",
          payload: {
            previousDigest: snapV1.digest,
            task: taskAUpgraded,
            presetSnapshotClaim: snapV2.claim,
            taskContractClaim: taskAContractV2.claim,
          },
        };
      appendRecorded({
        event: upgradeA,
        plan: presetSnapshotUpgradeWritePlan(upgradeA),
        blobs: [snapV2.blob, taskAContractV2.blob],
      });
      snapA = { ...snapA, revision: upgradeA.workspaceRevision, task: taskAUpgraded };

      const priorSubmission = snapA.executions[0]!.submission!,
        { opId: _amendOp, ...amendStamp } = nextStamp("amend-a"),
        amended = applyTransition(
          snapA,
          {
            ...normalizeTaskLifecycleCommand(
              { workspaceId: "ws-1", actor: owner, source: "local", expectedRevision: snapA.revision },
              {
                type: "SubmitExecution",
                taskId: taskAId,
                executionId: "exec-a-1",
                amend: true,
                submission: {
                  ...priorSubmission,
                  completionClaim: "amended cut after preset upgrade",
                  commitSha: "b".repeat(40),
                  completionContract: { ...completionContractV1, presetSnapshotDigest: snapV2.digest },
                },
              },
            ),
            ...amendStamp,
          },
          { actorBinding: owner, leaseVersion: null, sessionDisposition: "complete" },
        );
      appendRecorded(bundle(amended.event));

      // Task B: preset switch (standard-task -> docs-task, iteration + 1, closeoutOverrides & archiveOnComplete updated).
      const taskBId = "task_preset_switch",
        taskBInitial = makeTask(taskBId, "Switch preset", "preset-switch", snapV1, {
          closeoutOverrides: { review: false },
          archiveOnComplete: true,
        }),
        taskBContractV1 = makeContractClaim(taskBId, "preset-switch", snapV1.digest),
        bootB: TaskBootstrapEventV1 = {
          schema: "task-bootstrap-event/v1",
          ...nextStamp("boot-b"),
          taskId: taskBId,
          type: "task_bootstrapped",
          actor: owner,
          source: "local",
          payload: {
            task: taskBInitial,
            presetSnapshotClaim: snapV1.claim,
            initialDocumentClaims: [taskBContractV1.claim],
          },
        };
      appendRecorded({ event: bootB, plan: taskBootstrapWritePlan(bootB), blobs: [snapV1.blob, taskBContractV1.blob] });

      const taskBSwitched = {
          ...taskBInitial,
          completionGateIds: ["docs-check"],
          presetSnapshotDigest: snapDocs.digest,
          closeoutOverrides: { review: true },
          archiveOnComplete: false,
          iteration: 1,
          metadata: { ...taskBInitial.metadata, presetId: "docs-task", profileId: "strict" },
        },
        taskBContractV2 = makeContractClaim(taskBId, "preset-switch", snapDocs.digest),
        upgradeB: PresetSnapshotUpgradeEventV1 = {
          schema: "preset-snapshot-upgrade-event/v1",
          ...nextStamp("upgrade-b"),
          taskId: taskBId,
          type: "preset_snapshot_upgraded",
          actor: upgrader,
          source: "local",
          payload: {
            previousDigest: snapV1.digest,
            task: taskBSwitched,
            presetSnapshotClaim: snapDocs.claim,
            taskContractClaim: taskBContractV2.claim,
          },
        };
      appendRecorded({
        event: upgradeB,
        plan: presetSnapshotUpgradeWritePlan(upgradeB),
        blobs: [snapDocs.blob, taskBContractV2.blob],
      });

      // Task C: already superseded task receiving preset_snapshot_upgraded preserves terminal supersededTaskState.
      const taskCId = "task_superseded_upgrade",
        taskCInitial = makeTask(taskCId, "Superseded upgrade", "superseded-upgrade", snapV1, {
          closeoutOverrides: { review: false },
          archiveOnComplete: true,
        }),
        taskCContractV1 = makeContractClaim(taskCId, "superseded-upgrade", snapV1.digest),
        bootC: TaskBootstrapEventV1 = {
          schema: "task-bootstrap-event/v1",
          ...nextStamp("boot-c"),
          taskId: taskCId,
          type: "task_bootstrapped",
          actor: owner,
          source: "local",
          payload: {
            task: taskCInitial,
            presetSnapshotClaim: snapV1.claim,
            initialDocumentClaims: [taskCContractV1.claim],
          },
        };
      appendRecorded({ event: bootC, plan: taskBootstrapWritePlan(bootC), blobs: [snapV1.blob, taskCContractV1.blob] });

      const supersedeC = createTaskEvent<TaskMutationEvent>(
        { ...nextStamp("sup-c"), taskId: taskCId, actor: owner, source: "local" },
        "task_superseded",
        {
          task: supersededTaskState(taskCInitial, taskAId),
          mutation: { command: "supersede", reason: "replaced by task A", fields: ["status", "supersededBy"] },
        },
      );
      appendRecorded(bundle(supersedeC));

      const { closeoutOverrides: _cCo, archiveOnComplete: _cArch, ...taskCBaseForV2 } = taskCInitial,
        taskCStalePayload = {
          ...taskCBaseForV2,
          completionGateIds: ["ci"],
          presetSnapshotDigest: snapV2.digest,
        },
        taskCContractV2 = makeContractClaim(taskCId, "superseded-upgrade", snapV2.digest),
        upgradeC: PresetSnapshotUpgradeEventV1 = {
          schema: "preset-snapshot-upgrade-event/v1",
          ...nextStamp("upgrade-c"),
          taskId: taskCId,
          type: "preset_snapshot_upgraded",
          actor: upgrader,
          source: "local",
          payload: {
            previousDigest: snapV1.digest,
            task: taskCStalePayload,
            presetSnapshotClaim: snapV2.claim,
            taskContractClaim: taskCContractV2.claim,
          },
        };
      appendRecorded({
        event: upgradeC,
        plan: presetSnapshotUpgradeWritePlan(upgradeC),
        blobs: [snapV2.blob, taskCContractV2.blob],
      });
      await writer.drain();

      // 1. Full SQLite -> PG runStorageMigration (includes rebuildPgProjectionStream + auditMigrationProjection against SQLite).
      const exportDir = path.join(root, "export"),
        receipt = await runStorageMigration({
          repoId,
          runId: "preset-upgrade-run",
          source: { rootDir: sourceRoot, storage: { backend: "sqlite", scope: migScope } },
          target: {
            storage: {
              backend: "postgres",
              connectionString: fixture.connectionString,
              authorityConnectionString: fixture.managementConnectionString,
              scope: migScope,
            },
          },
          exportDirectory: exportDir,
        });
      assert.equal(receipt.phase, "target_activated");

      // 2. Compare incremental materializePgProjectionEvent vs rebuildPgProjectionStream (100% table parity + metadata preservation).
      const seedScope = async (client: PoolClient, scope: typeof incScope) => {
        await client.query(
          "INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,policy_epoch) VALUES($1,$2,$3,0) ON CONFLICT DO NOTHING",
          [scope.tenantId, scope.projectId, repoId],
        );
        for (const [sha256, bytes] of blobs) {
          await client.query(
            "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,'{}',0) ON CONFLICT DO NOTHING",
            [scope.tenantId, scope.projectId, sha256, bytes.byteLength, Buffer.from(bytes)],
          );
        }
      };

      const incTables: Record<string, unknown[]> = {},
        rebTables: Record<string, unknown[]> = {};
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await seedScope(client, incScope);
          for (const event of events) {
            const mat = await materializePgProjectionEvent(client, incScope, {
              event,
              sourceRevision: event.workspaceRevision,
              sourceHeadRevision: rev,
              readContentBlob: (sha) => blobs.get(sha) ?? null,
            });
            if (event.opId === upgradeA.opId) {
              assert.equal(mat.taskId, taskAId);
              assert.equal(mat.snapshot?.revision, upgradeA.workspaceRevision);
              assert.equal(mat.snapshot?.task?.presetSnapshotDigest, snapV2.digest);
              assert.deepEqual(mat.snapshot?.task?.completionGateIds, ["ci"]);
              assert.equal(mat.snapshot?.task?.closeoutOverrides, undefined);
              assert.equal(mat.snapshot?.task?.archiveOnComplete, undefined);
            }
          }
          const rows = await client.query<{
            task_id: string;
            workspace_revision: string;
            snapshot: TaskLifecycleSnapshot;
            raw_lease: Record<string, unknown> | null;
            package_path: string | null;
            generation: string;
            created_at: Date | null;
            completed_at: Date | null;
          }>(
            `SELECT task_id, workspace_revision, snapshot, raw_lease, package_path, generation, created_at, completed_at
           FROM ha_task_snapshots
           WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
           ORDER BY task_id`,
            [incScope.tenantId, incScope.projectId, incScope.policyEpoch],
          );
          const byId = new Map(rows.rows.map((row) => [row.task_id, row]));
          const rowA = byId.get(taskAId)!;
          assert.equal(rowA.snapshot.task?.presetSnapshotDigest, snapV2.digest);
          assert.equal(rowA.package_path, `tasks/${taskAId}-upgrade-amend`);
          assert.equal(rowA.generation, "v1");
          assert.notEqual(rowA.created_at, null);
          assert.equal(rowA.completed_at, null);
          assert.equal(rowA.raw_lease?.phase, "released");
          const rowB = byId.get(taskBId)!;
          assert.equal(rowB.snapshot.task?.presetSnapshotDigest, snapDocs.digest);
          assert.equal(rowB.snapshot.task?.iteration, 1);
          assert.equal(rowB.snapshot.task?.metadata?.presetId, "docs-task");
          assert.equal(rowB.snapshot.task?.metadata?.profileId, "strict");
          assert.deepEqual(rowB.snapshot.task?.closeoutOverrides, { review: true });
          assert.equal(rowB.snapshot.task?.archiveOnComplete, false);
          const rowC = byId.get(taskCId)!;
          assert.equal(rowC.snapshot.task?.presetSnapshotDigest, snapV2.digest);
          assert.equal(rowC.snapshot.task?.status, "cancelled");
          assert.equal(rowC.snapshot.task?.supersededBy, taskAId);
          assert.equal(rowC.snapshot.task?.packageDisposition, "archived");
          for (const table of PG_PROJECTION_AUDIT_TABLES) {
            incTables[table] = (
              await readPgProjectionStoredRows(client, table, incScope, {
                excludeColumns: ["tenant_id", "updated_at", "state_digest"],
              })
            ).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
          }

          // Negative validation guards on preset_snapshot_upgraded.
          await assert.rejects(
            materializePgProjectionEvent(client, incScope, {
              event: {
                ...upgradeB,
                eventId: "evt-bad-digest",
                opId: "op-bad-digest",
                workspaceRevision: rev + 1,
                payload: { ...upgradeB.payload, previousDigest: snapV1.digest },
              },
              sourceRevision: rev + 1,
              sourceHeadRevision: rev + 1,
              readContentBlob: (sha) => blobs.get(sha) ?? null,
            }),
            /preset snapshot upgrade basis mismatch/,
          );
          await assert.rejects(
            materializePgProjectionEvent(client, incScope, {
              event: {
                ...upgradeB,
                eventId: "evt-bad-title",
                opId: "op-bad-title",
                workspaceRevision: rev + 1,
                payload: {
                  ...upgradeB.payload,
                  previousDigest: snapDocs.digest,
                  task: { ...taskBSwitched, title: "Mutated immutable title", presetSnapshotDigest: snapV2.digest },
                  presetSnapshotClaim: snapV2.claim,
                  taskContractClaim: makeContractClaim(taskBId, "preset-switch", snapV2.digest).claim,
                },
              },
              sourceRevision: rev + 1,
              sourceHeadRevision: rev + 1,
              readContentBlob: (sha) => blobs.get(sha) ?? null,
            }),
            /preset snapshot upgrade changed immutable task fields/,
          );
        },
        incScope,
      );

      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await seedScope(client, rebScope);
          async function* batches() {
            yield { events };
          }
          await rebuildPgProjectionStream(client, rebScope, {
            batches: batches(),
            sourceRevision: rev,
            readContentBlob: (sha) => blobs.get(sha) ?? null,
          });
          for (const table of PG_PROJECTION_AUDIT_TABLES) {
            rebTables[table] = (
              await readPgProjectionStoredRows(client, table, rebScope, {
                excludeColumns: ["tenant_id", "updated_at", "state_digest"],
              })
            ).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
          }
        },
        rebScope,
      );

      assert.deepEqual(rebTables, incTables);
    } finally {
      await fixture.pool.end();
      await fixture.close();
      removeTempRepository(root);
    }
  };

  case4 = async () => {
    await assertPgMigrationResumeSkipAndDefaultSummary();
  };

  return { case0, case1, case2, case3, case4 };
}
