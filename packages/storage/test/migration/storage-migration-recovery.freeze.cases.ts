// Consolidated test case bodies from packages/storage/test/migration/storage-migration-freeze.integration.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { runtimeEventContentClaims } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import {
  canonicalEventWritePlan,
  makeTaskEventStore,
  type CanonicalWriteBundle,
} from "../../src/store/task-event-store.ts";
import {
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
import { openSqliteMigrationEndpoint } from "../../src/migration/sqlite-endpoint.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { auditMigrationProjection, migrationEventStream } from "../../src/migration/projection.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { openSqliteEventStore } from "../../src/store/sqlite-event-store.ts";
import { sqliteLedgerPath } from "../../src/store/sqlite-ledger-layout.ts";
import { appendRuntimeQueryFixtures } from "../postgres/pg-runtime-query-parity.fixture.ts";
import { initRepo } from "../store/task-event-store.fixtures.ts";
import { outcome, requested, runtimeEvent, started } from "../store/dispatch-lifecycle.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createStorageMigrationFreezeCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  const loop0: Array<{ title: string; fn: Wave15CaseFn }> = [];

  for (const reason of ["lease", "runtime"] as const)
    loop0.push({
      title: `freeze refuses an unreleased ${reason} before taking the writer epoch`,
      fn: async () => {
        const root = mkdtempSync(path.join(tmpdir(), "ha-freeze-refusal-")),
          repoId = "migration",
          scope = { tenantId: "tenant", projectId: "project", policyEpoch: 0, readers: [] };
        initRepo(root);
        const store = makeTaskEventStore({ repoId, rootDir: root });
        try {
          if (reason === "lease")
            for (const event of lifecycleFixture().events.slice(0, 2))
              store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
          else {
            const candidates: CanonicalWriteBundle[] = [];
            let revision = 1;
            await appendRuntimeQueryFixtures(
              async (value) => {
                candidates.push(value);
                revision++;
              },
              () => revision,
            );
            for (const value of candidates.slice(0, 3)) store.append(value);
          }
          const endpoint = openSqliteMigrationEndpoint({ rootDir: root, repoId, scope }),
            before = await endpoint.epoch();
          try {
            await assert.rejects(endpoint.export("refusal"), { code: `storage_migration_${reason}_active` });
            assert.equal(await endpoint.epoch(), before);
            assert.equal(await endpoint.state(), null);
            process.stdout.write(`MIGRATION_FREEZE_REFUSAL ${reason}: no epoch takeover\n`);
          } finally {
            await endpoint.close();
          }
        } finally {
          await store.drain();
          removeTempRepository(root);
        }
      },
    });

  case0 = async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-settled-dispatch-migration-")),
      sourceRoot = path.join(root, "source"),
      targetRoot = path.join(root, "target"),
      scope = { tenantId: "tenant", projectId: "project", policyEpoch: 0, readers: [] };
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(targetRoot, { recursive: true });
    initRepo(sourceRoot);
    initRepo(targetRoot);
    const writer = makeTaskEventStore({ repoId: "settled-dispatch", rootDir: sourceRoot }),
      events = [
        requested("dispatch-ruling", "session-ruling"),
        started("session-ruling"),
        runtimeEvent("runtime_session_exited", { runtimeSessionId: "session-ruling" }),
        outcome("session-ruling", "failed", {
          classification: "awaiting_ruling",
          reason: "operator_ruling_needed",
          fallbackState: "exhausted",
        }),
        requested("dispatch-backoff", "session-backoff"),
        started("session-backoff"),
        runtimeEvent("runtime_session_exited", { runtimeSessionId: "session-backoff" }),
        outcome("session-backoff", "failed", {
          classification: "provider_quota",
          reason: "quota",
          fallbackState: "scheduled",
        }),
      ];
    let source: ReturnType<typeof openSqliteMigrationEndpoint> | undefined,
      target: ReturnType<typeof openSqliteMigrationEndpoint> | undefined;
    try {
      for (const [index, raw] of events.entries()) {
        const event = { ...raw, workspaceRevision: index + 1 };
        writer.append({
          event,
          plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
          blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: "" })),
        });
      }
      await writer.drain();
      source = openSqliteMigrationEndpoint({ rootDir: sourceRoot, repoId: "settled-dispatch", scope });
      target = openSqliteMigrationEndpoint({ rootDir: targetRoot, role: "target", repoId: "settled-dispatch", scope });
      const before = await source.export("settled-run"),
        receipt = await migrateStorage({
          repoId: "settled-dispatch",
          runId: "settled-run",
          source,
          target,
          exportDirectory: path.join(root, "export"),
        });
      assert.equal(receipt.phase, "target_activated");
      assert.deepEqual(await target.export("settled-run"), before);
    } finally {
      await source?.close();
      await target?.close();
      removeTempRepository(root);
    }
  };

  case1 = async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-sqlite-audit-dedup-")),
      repoId = "sqlite-audit-dedup",
      actor = { principal: { personId: "person-migration" }, executor: null },
      full: DecisionDocumentState = {
        decisionId: "dec_AUDIT_DEDUP",
        state: "proposed",
        title: "Historical proposed decision without review arrays",
        question: "Does SQLite audit deduplicate actual scans?",
        riskTier: "medium",
        urgency: "medium",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["storage"], productLines: [] },
        proposer: actor,
        arbiter: null,
        proposedAt: "2026-07-11T00:00:00.000Z",
        decidedAt: null,
        workspaceRevision: 1,
        chosen: [{ id: "CH1", text: "Deduplicate actual scan when SQLite digest matches." }],
        rejected: [{ id: "RJ1", text: "Rescan every document twice.", whyNot: "Doubles cold audit cost." }],
        claims: [{ id: "CL1", text: "Drift still fails closed.", loadBearing: true, fulfillment: null }],
        relations: [],
        provenance: [],
        judgmentConsents: [],
        reviews: [],
        reviewResponses: [],
        reviewOverrides: [],
      },
      body = renderDecisionDocument(full, null, "\n# Audit Dedup\n\nBody.\n"),
      bytes = Buffer.from(body, "utf8"),
      sha256 = sha256Text(body),
      event: MigrationImportEventV1 = {
        schema: "migration-import-event/v1",
        eventId: "evt-migrated-dec_AUDIT_DEDUP",
        workspaceRevision: 1,
        opId: "op-migrated-dec_AUDIT_DEDUP",
        type: "entity_migrated",
        actor,
        source: MIGRATION_IMPORT_SOURCE,
        occurredAt: "2026-07-11T00:00:00.000Z",
        payload: {
          migratedFrom: "dec_AUDIT_DEDUP",
          generation: "v0",
          entity: {
            kind: "decision",
            decision: full,
            documentClaim: {
              path: "decisions/decision-dec_AUDIT_DEDUP/decision.md",
              sha256,
              size: bytes.byteLength,
              mediaType: "text/markdown",
              policyId: MIGRATION_DOCUMENT_POLICY_ID,
            },
          },
        },
      };
    try {
      initRepo(root);
      const writer = makeTaskEventStore({ repoId, rootDir: root });
      writer.append({
        event,
        plan: migrationImportWritePlan(event),
        blobs: [{ sha256, size: bytes.byteLength, mediaType: "text/markdown", body }],
      });
      await writer.drain();

      const store = openSqliteEventStore({
        repoId,
        databasePath: sqliteLedgerPath(root, 3),
        generation: 3,
        conversionSourceGeneration: 2,
      });
      try {
        const replaySource = {
            revision: store.revision(),
            readHead: () => store.headIdentity(),
            readBatch: (after: number, limit: number) =>
              store.eventRowPage(after, limit).rows.map((row) => JSON.parse(row.eventJson)),
            readEventsByRevisions: (revisions: readonly number[]) => store.eventsByRevisions(revisions),
            readContentBlob: (sha256Digest: string) => store.readContentObject(sha256Digest),
          },
          projection = makeTaskProjection({
            rootDir: root,
            eventStore: migrationEventStream(repoId, replaySource),
            now: () => "1970-01-01T00:00:00.000Z",
          });
        try {
          projection.catchUp?.();
          let actualDocumentReads = 0,
            actualEventScans = 0;
          const spiedActual = {
            ...projection,
            readDocument: (...args: Parameters<typeof projection.readDocument>) => {
              actualDocumentReads++;
              return projection.readDocument(...args);
            },
            readCanonicalEvents: (...args: Parameters<typeof projection.readCanonicalEvents>) => {
              actualEventScans++;
              return projection.readCanonicalEvents(...args);
            },
          };
          const witness = await auditMigrationProjection(repoId, replaySource, spiedActual, true);
          assert.match(witness.digest, /^sha256:[0-9a-f]{64}$/u);
          assert.equal(actualDocumentReads, 0, "sqliteActual audit must not duplicate readDocument scans on actual");
          assert.equal(
            actualEventScans,
            0,
            "sqliteActual audit must not duplicate readCanonicalEvents scans on actual",
          );

          await assert.rejects(
            auditMigrationProjection(
              repoId,
              replaySource,
              {
                ...projection,
                listPinnedEntities: () => ({
                  ...projection.listPinnedEntities(),
                  rows: [{ entityRef: "task/forged", pinnedAt: "2026-01-01T00:00:00.000Z", pinnedBy: "forged" }],
                }),
              },
              true,
            ),
            { code: "storage_migration_mismatch" },
          );
        } finally {
          projection.close();
        }
      } finally {
        store.close();
      }
    } finally {
      removeTempRepository(root);
    }
  };

  return { case0, case1, loop0 };
}
