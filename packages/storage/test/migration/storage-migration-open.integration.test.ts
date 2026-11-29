// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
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
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { ensurePgProjectionSchema, PG_PROJECTION_AUDIT_TABLES } from "../../src/pg/pg-projection-schema.ts";
import { readPgProjectionStoredRows } from "../../src/pg/pg-projection-stored-rows.ts";
import { materializePgProjectionEvent, rebuildPgProjectionStream } from "../../src/pg/pg-task-event-materialize.ts";
import { POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS } from "../../src/postgres/event-ledger-schema.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { openStorageMigrationEndpoint } from "../../src/migration/open.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { loadPgMigrationManifest } from "../../src/migration/postgres-import.ts";
import { openSqliteMigrationEndpoint } from "../../src/migration/sqlite-endpoint.ts";
import { migrationBlobPath } from "../../src/migration/stream-files.ts";
import type { StorageMigrationManifest } from "../../src/migration/types.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { bundle, eventAt, initRepo } from "../store/task-event-store.fixtures.ts";
import { startManagedPostgresFixture } from "../postgres/managed-postgres.fixture.ts";
import { pgRuntimeFixture } from "../postgres/pg-runtime.fixture.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

test("openStorageMigrationEndpoint prefers authorityConnectionString over pooled connectionString", async () => {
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
      assert.equal(trapHits, 0, "migration endpoint must connect via authorityConnectionString, not connectionString");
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
});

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

test("real PostgreSQL: SQLite->PG migration handles historical proposed migration-import decision missing review arrays", async () => {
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
});

test("real PostgreSQL: rebuildPgProjectionStream refreshes decision search once per decision and matches incremental replay 100%", async () => {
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
            if (sql.includes("DELETE FROM ha_decision_positions") && sql.includes("decision_id")) rebPositionDeletes++;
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
    assert.equal(rebPositionDeletes, 2);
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
});
