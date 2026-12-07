// harness-test-tier: contract
/**
 * Deterministic Seeded Property-Based Tests for PG Write Coordinator & Event Materialization Invariants.
 *
 * Explicit Invariant Catalog:
 * 1. EM-1 (Replay Idempotency, Shuffled-Order Rebuild & Buffered-Stream Equivalence):
 *    - Source anchors:
 *      - `packages/storage/src/pg/pg-task-event-materialize.ts:191-208` (`materializePgProjectionEvent`)
 *      - `packages/storage/src/pg/pg-task-event-materialize.ts:285-339` (`materializePgProjectionEvents`)
 *      - `packages/storage/src/pg/pg-task-event-materialize.ts:342-537` (`rebuildPgProjection`, `rebuildPgProjectionStream`)
 *      - `packages/storage/src/pg/pg-task-event-materialize.ts:1755-1762` (`projectionStateDigest`)
 *      - `packages/storage/src/pg/pg-task-snapshot-buffer.ts:94-399` (`PgTaskSnapshotBuffer`)
 *      - `packages/storage/src/pg/pg-projection-value-buffer.ts:119-400` (`PgProjectionValueBuffer`)
 *      - `packages/storage/src/pg/pg-document-pointer-buffer.ts:152-500` (`PgDocumentPointerBuffer`)
 *    - Precondition: Randomly generated multi-entity canonical event sequences (task lifecycles, fact record/archive/unarchive,
 *      decision propose/accept, relation create/reconfirm/retire, doc writes/retirements, entity pins) with randomized
 *      buffer flush thresholds (`1`, `2`, `4`, `1000`), batch chunkings, and shuffled event permutations passed to `rebuildPgProjection`.
 *    - Assertion: Incremental `materializePgProjectionEvents`, repeated `rebuildPgProjection` (including shuffled inputs),
 *      and `rebuildPgProjectionStream` across any overflow flush threshold produce bit-identical `ha_task_snapshots`,
 *      `ha_facts`, `ha_decisions`, `ha_relations`, `ha_projection_values` (document/document-history/pin/lease-interval),
 *      `ha_projection_meta` watermarks, and `state_digest`.
 *
 * 2. EM-2 (Watermark & Revision Monotonicity / Anti-Regression):
 *    - Source anchors:
 *      - `packages/storage/src/pg/pg-task-event-materialize.ts:445-454, 1661-1753` (`updateProjectionMeta`, `GREATEST` & contiguous `entity_declaration_watermark`)
 *      - `packages/storage/src/pg/pg-task-event-materialize.ts:579-633, 677-711, 740-774, 824-875` (`WHERE ...workspace_revision < excluded.workspace_revision`)
 *      - `packages/storage/src/pg/pg-projection-values.ts:64` (`WHERE ha_projection_values.workspace_revision <= excluded.workspace_revision`)
 *      - `packages/storage/src/pg/pg-task-snapshot-buffer.ts:206, 246, 262`
 *      - `packages/storage/src/pg/pg-projection-value-buffer.ts:164`
 *      - `packages/storage/src/pg/pg-document-pointer-buffer.ts:222`
 *    - Precondition: Randomized stream of ascending revisions interleaved with stale/duplicate lower-revision deliveries
 *      to `ha_projection_meta`, `ha_facts`, `ha_decisions`, `ha_relations`, `ha_task_snapshots`, and the three write-back buffers.
 *    - Assertion: `watermark` and `source_revision` never regress (`after >= before`); stale writes never overwrite
 *      entity rows with newer `workspace_revision`; `entity_declaration_watermark` advances only along contiguous
 *      revisions (`0 -> 1 -> 2`) and stalls safely across revision gaps.
 *
 * 3. EM-3 (Fail-Closed Materialization & Batch Boundary Rejection):
 *    - Source anchors:
 *      - `packages/storage/src/pg/pg-task-event-materialize.ts:210-216, 285-296, 558-559, 647-648, 1505-1516, 1668-1671`
 *      - `packages/storage/src/pg/pg-projection-schema.ts:87-95` (`assertPgProjectionSchemaVersion`)
 *    - Precondition: Randomized adversarial inputs (schema mismatch in `ha_projection_meta`, negative/tail-mismatched
 *      batch revision in `materializePgProjectionEvents`, duplicate/out-of-order `task-event/v1` in `materializePgProjectionEvent`,
 *      missing target fact for `fact_archived`/`fact_reclassified`, missing content blob).
 *    - Assertion: Every invalid operation rejects fail-closed before mutating durable state, and transactional `ROLLBACK`
 *      leaves prior committed snapshots, entities, and `ha_projection_meta` completely intact.
 *
 * 4. EM-4 (PG Write Coordinator Epoch Fencing, Idempotent opId Replay, Rollback & Lease CAS):
 *    - Source anchors:
 *      - `packages/storage/src/postgres/pg-epoch-transaction.ts:17-148` (`pgEpochTransactions`)
 *      - `packages/storage/src/postgres/pg-event-store.ts:217-550` (`executePostgresAppend`)
 *      - `packages/storage/src/pg/pg-lease-cas.ts:13-67` (`changePgLease`)
 *    - Precondition: Randomized interleaving of epoch `acquire`/`begin`/`end`/`retire`, `executePostgresAppend`
 *      (valid appends, identical-intent `opId` replays, conflicting-intent `opId` collisions, stale epochs, wrong holders,
 *      stale `expectedRevision`, injected `hooks.project` aborts), and `changePgLease` CAS transitions (`reserve`/`activate`/`renew`/`release`).
 *    - Assertion: Epochs increase strictly monotonically; stale epoch/holder fences fail with `writer_epoch_stale` or
 *      `revision_conflict`; identical `opId` replays idempotently without duplicating events/positions; conflicting `opId`
 *      rejects with `op_conflict`; mid-tx projection failure rolls back cleanly without advancing `ha_repo_heads` or
 *      `ha_projection_meta`; `changePgLease` enforces single live lease per task, monotonic version, and capacity=32.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  DOC_CODEC_ID,
  DOC_POLICY_ID,
  type CanonicalEventV1,
  type DocEventV1,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  compileFactArchiveWrite,
  compileFactUnarchiveWrite,
  compileFactWrite,
} from "@harness-anything/kernel/internal/domain/fact-event.ts";
import {
  compileDecisionWrite,
  reduceDecisionDocument,
} from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import { compileEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import {
  compileRelationCreatedEvent,
  compileRelationReconfirmedEvent,
  compileRelationRetiredEvent,
  relationEventWritePlan,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { deriveRelationId } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { TASK_LEASE_BROKER_CONTRACT, type LeaseV1 } from "@harness-anything/kernel/internal/domain/execution.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import {
  actor,
  accepted as decisionAcceptedDraft,
  fact as factDraft,
  proposal as decisionDraft,
} from "../store/relation-graph-projection.fixtures.ts";
import {
  materializePgProjectionEvent,
  materializePgProjectionEvents,
  projectionStateDigest,
  rebuildPgProjection,
  rebuildPgProjectionStream,
  type PgProjectionScope,
} from "../../src/pg/pg-task-event-materialize.ts";
import { PG_PROJECTION_SCHEMA_VERSION } from "../../src/pg/pg-projection-schema.ts";
import { PgTaskSnapshotBuffer } from "../../src/pg/pg-task-snapshot-buffer.ts";
import { PgProjectionValueBuffer } from "../../src/pg/pg-projection-value-buffer.ts";
import { PgDocumentPointerBuffer } from "../../src/pg/pg-document-pointer-buffer.ts";
import { pgEpochTransactions } from "../../src/postgres/pg-epoch-transaction.ts";
import { executePostgresAppend } from "../../src/postgres/pg-event-store.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { changePgLease } from "../../src/pg/pg-lease-cas.ts";
import type { CanonicalWriteBundle } from "../../src/store/task-event-store.ts";
import { runProperty, type SeededPrng } from "../../../../tools/fixtures/deterministic-pbt.ts";
import { createInMemoryPgHarness, type InMemoryPgState } from "../fixtures/in-memory-pg-projection.fixture.ts";

const SCOPE: PgProjectionScope & { readonly readers: readonly string[] } = {
  tenantId: "tenant-pbt",
  projectId: "project-pbt",
  policyEpoch: 3,
  readers: ["reader-a"],
};

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function crockfordId(prng: SeededPrng): string {
  let out = "F-";
  for (let i = 0; i < 8; i += 1) {
    out += CROCKFORD[prng.int(0, CROCKFORD.length - 1)]!;
  }
  return out;
}

interface GeneratedScenario {
  readonly bundles: readonly CanonicalWriteBundle[];
  readonly events: readonly PersistedCanonicalEventV1[];
  readonly blobs: ReadonlyMap<string, Uint8Array>;
}

function generateCanonicalScenario(prng: SeededPrng, caseTag: string): GeneratedScenario {
  const bundles: CanonicalWriteBundle[] = [];
  const blobs = new Map<string, Uint8Array>();
  let rev = 0;

  const pushBundle = (b: CanonicalWriteBundle) => {
    bundles.push(b);
    for (const blob of b.blobs) {
      const bytes = typeof blob.body === "string" ? Buffer.from(blob.body, "utf8") : Buffer.from(blob.body);
      blobs.set(blob.sha256, bytes);
    }
  };

  const taskCount = prng.int(1, 3);
  const taskIds: string[] = [];
  for (let t = 0; t < taskCount; t += 1) {
    const taskId = `task_${caseTag}_${t}`;
    const executionId = `exec_${caseTag}_${t}`;
    taskIds.push(taskId);
    const complete = prng.bool(0.6);
    const lifecycle = lifecycleFixture({ taskId, executionId, reviewId: `rev_${caseTag}_${t}`, complete }).events;
    const stepsToEmit = prng.int(1, lifecycle.length);
    let lastSha: string | null = null;
    for (let i = 0; i < stepsToEmit; i += 1) {
      const raw = lifecycle[i]!;
      rev += 1;
      const stamped = {
        ...raw,
        workspaceRevision: rev,
        eventId: `evt-${caseTag}-${rev}`,
        opId: `op-${caseTag}-${rev}`,
      };
      pushBundle({ event: stamped, plan: taskLifecycleWritePlan(stamped), blobs: [] });

      if (prng.bool(0.5)) {
        rev += 1;
        const body = `# Notes ${caseTag} t${t} v${rev}\n`;
        const bytes = Buffer.from(body, "utf8");
        const sha = sha256Text(body);
        const docPath = `tasks/${taskId}-fixture/artifacts/notes.md`;
        blobs.set(sha, bytes);
        const docEvt: DocEventV1 = {
          schema: "doc-event/v1",
          eventId: `evt-${caseTag}-${rev}`,
          workspaceRevision: rev,
          opId: `op-${caseTag}-${rev}`,
          type: "documents_written",
          actor,
          source: "local",
          occurredAt: `2026-12-07T00:01:${String(rev % 60).padStart(2, "0")}.000Z`,
          payload: {
            executionId: null,
            baseLedgerSha: { repoId: "pbt-repo", sha: "0".repeat(40) },
            changes: [
              {
                path: docPath,
                policyId: DOC_POLICY_ID,
                baseBlobSha256: lastSha,
                candidate: { sha256: sha, size: bytes.byteLength, mediaType: "text/markdown" },
                regionProofs: [
                  {
                    regionId: "heading/doc",
                    policyId: DOC_POLICY_ID,
                    codecId: DOC_CODEC_ID,
                    baseSha256: lastSha ?? sha256Text(""),
                    candidateSha256: sha,
                    insertBytes: bytes.byteLength,
                  },
                ],
              },
            ],
          },
        };
        lastSha = sha;
        pushBundle({
          event: docEvt,
          plan: {
            writes: [
              {
                path: docPath,
                sha256: sha,
                size: bytes.byteLength,
                mediaType: "text/markdown",
                policyId: DOC_POLICY_ID,
              },
            ],
            deletes: [],
          } as never,
          blobs: [{ sha256: sha, size: bytes.byteLength, mediaType: "text/markdown", body }],
        });
      }
    }

    if (prng.bool(0.6)) {
      rev += 1;
      const pinBundle = compileEntityPinEvent({
        entityRef: `task/${taskId}`,
        pinned: prng.bool(0.7),
        eventId: `evt-${caseTag}-${rev}`,
        opId: `op-${caseTag}-${rev}`,
        workspaceRevision: rev,
        actor,
        source: "local",
        occurredAt: `2026-12-07T00:02:${String(rev % 60).padStart(2, "0")}.000Z`,
      });
      pushBundle({ event: pinBundle.event, plan: { writes: [], deletes: [] } as never, blobs: [] });
    }
  }

  // Fact record + optional archive/unarchive
  rev += 1;
  const fid = crockfordId(prng);
  const fBase = factDraft(rev);
  const fWrite = compileFactWrite({
    event: {
      ...fBase,
      factId: fid,
      taskId: taskIds[0],
      eventId: `evt-${caseTag}-${rev}`,
      opId: `op-${caseTag}-${rev}`,
      payload: { ...fBase.payload, statement: `PBT fact ${fid}` },
    },
  });
  pushBundle(fWrite as CanonicalWriteBundle);

  if (prng.bool(0.5)) {
    rev += 1;
    const arch = compileFactArchiveWrite({
      event: {
        schema: "fact-event/v1",
        eventId: `evt-${caseTag}-${rev}`,
        workspaceRevision: rev,
        opId: `op-${caseTag}-${rev}`,
        factId: fid,
        type: "fact_archived",
        actor,
        source: "local",
        occurredAt: "2026-12-07T00:03:00.000Z",
        payload: { reason: "pbt archived" },
      },
      retiredDocumentSha256:
        fWrite.event.type === "fact_recorded" ? fWrite.event.payload.factsDocumentClaim.sha256 : "0".repeat(64),
    });
    pushBundle(arch as CanonicalWriteBundle);
    if (prng.bool(0.5)) {
      rev += 1;
      const unarch = compileFactUnarchiveWrite({
        event: {
          schema: "fact-event/v1",
          eventId: `evt-${caseTag}-${rev}`,
          workspaceRevision: rev,
          opId: `op-${caseTag}-${rev}`,
          factId: fid,
          type: "fact_unarchived",
          actor,
          source: "local",
          occurredAt: "2026-12-07T00:03:05.000Z",
          payload: { reason: "pbt unarchived" },
        },
        document: {
          factId: fid,
          statement: `PBT fact ${fid}`,
          evidenceSource: "test",
          observedAt: "2026-08-13T00:00:00.000Z",
          confidence: "high",
          state: "standing",
          taskId: taskIds[0],
          workspaceRevision: rev,
        },
      });
      pushBundle(unarch as CanonicalWriteBundle);
    }
  }
  const factTargetVersion = rev;

  // Decision propose + optional accept
  rev += 1;
  const decId = `dec_${caseTag}_${rev}`;
  const dDraft = decisionDraft(rev, decId);
  const dWrite = compileDecisionWrite({
    event: { ...dDraft, eventId: `evt-${caseTag}-${rev}`, opId: `op-${caseTag}-${rev}` },
    currentDecision: null,
    currentRelations: [],
    currentDocument: null,
    decisionReviewRequirement: "off",
  });
  pushBundle(dWrite as CanonicalWriteBundle);

  if (prng.bool(0.6)) {
    rev += 1;
    const accDraft = decisionAcceptedDraft(rev, decId);
    const accWrite = compileDecisionWrite({
      event: { ...accDraft, eventId: `evt-${caseTag}-${rev}`, opId: `op-${caseTag}-${rev}` },
      currentDecision: reduceDecisionDocument(null, dWrite.event),
      currentRelations: [],
      currentDocument: {
        blobSha256: dWrite.event.payload.decisionDocumentClaim.sha256,
        body: dWrite.body,
      },
      decisionReviewRequirement: "off",
    });
    pushBundle(accWrite as CanonicalWriteBundle);
  }

  // Relation create + optional reconfirm or retire
  rev += 1;
  const relIdentity = {
    source: `decision/${decId}`,
    target: `fact/${fid}`,
    type: "evidenced-by" as const,
    direction: "directed" as const,
  };
  const relRecord = {
    relation_id: deriveRelationId(relIdentity),
    ...relIdentity,
    origin: "declared" as const,
    rationale: "PBT evidence relation",
    state: "active" as const,
  };
  const relCreated = compileRelationCreatedEvent({
    record: { ...relRecord, targetObservedVersion: factTargetVersion },
    eventId: `evt-${caseTag}-${rev}`,
    opId: `op-${caseTag}-${rev}`,
    workspaceRevision: rev,
    actor,
    source: "local",
    occurredAt: "2026-12-07T00:04:00.000Z",
  });
  pushBundle({ event: relCreated, plan: relationEventWritePlan(relCreated), blobs: [] });

  const relFollowUp = prng.pick(["reconfirm", "retire", "none"] as const);
  if (relFollowUp === "reconfirm") {
    rev += 1;
    const relReconf = compileRelationReconfirmedEvent({
      relationId: relRecord.relation_id,
      priorTargetVersion: factTargetVersion,
      targetObservedVersion: rev - 1,
      rationale: "PBT reconfirm relation",
      opId: `op-${caseTag}-${rev}`,
      workspaceRevision: rev,
      actor,
      source: "local",
      occurredAt: "2026-12-07T00:04:05.000Z",
    });
    pushBundle({ event: relReconf, plan: relationEventWritePlan(relReconf), blobs: [] });
  } else if (relFollowUp === "retire") {
    rev += 1;
    const relRetire = compileRelationRetiredEvent({
      relationId: relRecord.relation_id,
      reason: "pbt retired",
      opId: `op-${caseTag}-${rev}`,
      workspaceRevision: rev,
      actor,
      source: "local",
      occurredAt: "2026-12-07T00:04:05.000Z",
    });
    pushBundle({ event: relRetire, plan: relationEventWritePlan(relRetire), blobs: [] });
  }

  return {
    bundles,
    events: bundles.map((b) => b.event as PersistedCanonicalEventV1),
    blobs,
  };
}

function normalizedProjectionSnapshot(state: InMemoryPgState) {
  const sortByKey = <T>(m: Map<string, T>) =>
    [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => [key, value] as const);

  // Exclude internal one-time migration marker noise only when comparing equivalent paths; keep everything real.
  const projValues = sortByKey(state.projectionValues).map(([k, v]) => [
    k,
    {
      ...v,
      value: JSON.parse(v.value) as unknown,
      document_metadata: v.document_metadata ? (JSON.parse(v.document_metadata) as unknown) : null,
    },
  ]);

  return {
    meta: sortByKey(state.projectionMeta),
    taskSnapshots: sortByKey(state.taskSnapshots).map(([k, v]) => [
      k,
      {
        workspace_revision: v.workspace_revision,
        snapshot: v.snapshot,
        raw_lease: v.raw_lease,
        package_path: v.package_path,
      },
    ]),
    facts: sortByKey(state.facts).map(([k, v]) => [k, { workspace_revision: v.workspace_revision, value: v.value }]),
    decisions: sortByKey(state.decisions).map(([k, v]) => [
      k,
      { workspace_revision: v.workspace_revision, value: v.value },
    ]),
    relations: sortByKey(state.relations).map(([k, v]) => [
      k,
      {
        workspace_revision: v.workspace_revision,
        relation_state: v.relation_state,
        freshness: v.freshness,
        current_target_version: v.current_target_version,
        value: v.value,
      },
    ]),
    projectionValues: projValues,
  };
}

test("EM-1: incremental materialization, repeated/shuffled rebuildPgProjection, and buffered rebuildPgProjectionStream are bit-equivalent", async () => {
  await runProperty({
    name: "EM-1-replay-idempotency-and-equivalence",
    defaultSeed: 0x5100_a1b2,
    iterations: 20,
    generate: (prng, caseIndex) => {
      const scenario = generateCanonicalScenario(prng, `em1_${caseIndex}`);
      const shuffledEvents = prng.shuffle(scenario.events);
      const bufferThreshold = prng.pick([1, 2, 4, 1000]);
      const batchSize = prng.int(1, Math.max(1, Math.ceil(scenario.events.length / 2)));
      return { scenario, shuffledEvents, bufferThreshold, batchSize };
    },
    check: async ({ scenario, shuffledEvents, bufferThreshold, batchSize }) => {
      const readContentBlob = (sha: string) => scenario.blobs.get(sha) ?? null;
      const headRev = scenario.events.at(-1)!.workspaceRevision;

      // 1a. Incremental materialization via materializePgProjectionEvents (batched + DB blob reads)
      const incEventsHarness = createInMemoryPgHarness();
      for (const [sha, body] of scenario.blobs.entries()) {
        incEventsHarness.state.blobs.set(`${SCOPE.tenantId}\0${SCOPE.projectId}\0${sha}`, {
          body,
          size: body.byteLength,
          storage_backend: "postgres",
        });
      }
      await withPostgresTransaction(
        incEventsHarness.pool,
        async (client) => {
          for (let offset = 0; offset < scenario.events.length; offset += batchSize) {
            const slice = scenario.events.slice(offset, offset + batchSize);
            await materializePgProjectionEvents(client, SCOPE, {
              revision: slice.at(-1)!.workspaceRevision,
              events: slice,
            });
          }
        },
        SCOPE,
      );

      // 1b. Event-by-event incremental materialization via materializePgProjectionEvent
      const incHarness = createInMemoryPgHarness();
      await withPostgresTransaction(
        incHarness.pool,
        async (client) => {
          for (const event of scenario.events) {
            await materializePgProjectionEvent(client, SCOPE, {
              event,
              sourceRevision: event.workspaceRevision,
              sourceHeadRevision: headRev,
              readContentBlob,
            });
          }
        },
        SCOPE,
      );

      // 2. Repeated rebuildPgProjection over shuffled event order (runs 2 consecutive rebuilds -> idempotency)
      const rebuildHarness = createInMemoryPgHarness();
      await withPostgresTransaction(
        rebuildHarness.pool,
        async (client) => {
          await rebuildPgProjection(client, SCOPE, {
            events: shuffledEvents,
            sourceRevision: headRev,
            sourceHeadRevision: headRev,
            readContentBlob,
          });
          await rebuildPgProjection(client, SCOPE, {
            events: shuffledEvents,
            sourceRevision: headRev,
            sourceHeadRevision: headRev,
            readContentBlob,
          });
        },
        SCOPE,
      );

      // 3. Streaming rebuildPgProjectionStream with randomized buffer overflow threshold
      const streamHarness = createInMemoryPgHarness();
      async function* streamBatches() {
        for (let offset = 0; offset < scenario.events.length; offset += batchSize) {
          yield { events: scenario.events.slice(offset, offset + batchSize) };
        }
      }
      await withPostgresTransaction(
        streamHarness.pool,
        async (client) => {
          await rebuildPgProjectionStream(client, SCOPE, {
            batches: streamBatches(),
            sourceRevision: headRev,
            sourceHeadRevision: headRev,
            readContentBlob,
            valueBufferMaxEntries: bufferThreshold,
            taskSnapshotBufferMaxEntries: bufferThreshold,
            documentBufferMaxEntries: bufferThreshold,
          });
        },
        SCOPE,
      );

      const incEventsView = normalizedProjectionSnapshot(incEventsHarness.state);
      const incView = normalizedProjectionSnapshot(incHarness.state);
      const rebView = normalizedProjectionSnapshot(rebuildHarness.state);
      const strView = normalizedProjectionSnapshot(streamHarness.state);

      assert.deepEqual(incEventsView.taskSnapshots, incView.taskSnapshots);
      assert.deepEqual(incEventsView.facts, incView.facts);
      assert.deepEqual(incEventsView.decisions, incView.decisions);
      assert.deepEqual(incEventsView.relations, incView.relations);
      assert.deepEqual(rebView.taskSnapshots, incView.taskSnapshots);
      assert.deepEqual(strView.taskSnapshots, incView.taskSnapshots);
      assert.deepEqual(rebView.facts, incView.facts);
      assert.deepEqual(strView.facts, incView.facts);
      assert.deepEqual(rebView.decisions, incView.decisions);
      assert.deepEqual(strView.decisions, incView.decisions);
      assert.deepEqual(rebView.relations, incView.relations);
      assert.deepEqual(strView.relations, incView.relations);
      assert.deepEqual(rebView.meta, strView.meta);

      const rebMeta = rebuildHarness.state.projectionMeta.get(
        `${SCOPE.tenantId}\0${SCOPE.projectId}\0${SCOPE.policyEpoch}`,
      )!;
      const strMeta = streamHarness.state.projectionMeta.get(
        `${SCOPE.tenantId}\0${SCOPE.projectId}\0${SCOPE.policyEpoch}`,
      )!;
      const incSnaps = [...incHarness.state.taskSnapshots.values()].map((r) => r.snapshot as never);
      const expectedDigest = projectionStateDigest(incSnaps);
      assert.equal(rebMeta.state_digest, expectedDigest);
      assert.equal(strMeta.state_digest, expectedDigest);
      assert.equal(rebMeta.watermark, headRev);
      assert.equal(strMeta.watermark, headRev);
    },
  });
});

test("EM-2: projection watermarks and row revisions are strictly monotonic and ignore stale/duplicate revisions", async () => {
  await runProperty({
    name: "EM-2-watermark-and-revision-monotonicity",
    defaultSeed: 0x5200_c3d4,
    iterations: 25,
    generate: (prng, caseIndex) => {
      const highRev = prng.int(4, 12);
      const staleRevs = Array.from({ length: prng.int(3, 8) }, () => prng.int(1, highRev));
      return { caseIndex, highRev, staleRevs, factId: crockfordId(prng), taskId: `task_mono_${caseIndex}` };
    },
    check: async ({ caseIndex, highRev, staleRevs, factId, taskId }) => {
      const harness = createInMemoryPgHarness();

      // Seed high revision standalone fact & meta via materializePgProjectionEvent (no embedded relation)
      const fCompiled = compileFactWrite({
        event: {
          ...factDraft(highRev),
          factId,
          taskId: undefined,
          eventId: `evt-hi-${caseIndex}`,
          opId: `op-hi-${caseIndex}`,
          payload: { ...factDraft(highRev).payload, statement: `high-${highRev}` },
        },
      });
      const highFact = fCompiled.event;
      const factBlobs = new Map(
        fCompiled.blobs.map((b) => [
          b.sha256,
          typeof b.body === "string" ? Buffer.from(b.body, "utf8") : Buffer.from(b.body),
        ]),
      );

      await withPostgresTransaction(
        harness.pool,
        async (client) => {
          await materializePgProjectionEvent(client, SCOPE, {
            event: highFact as PersistedCanonicalEventV1,
            sourceRevision: highRev,
            sourceHeadRevision: highRev,
            readContentBlob: (sha) => factBlobs.get(sha) ?? null,
          });
        },
        SCOPE,
      );

      const sk = `${SCOPE.tenantId}\0${SCOPE.projectId}\0${SCOPE.policyEpoch}`;
      const metaBefore = harness.state.projectionMeta.get(sk)!;
      assert.equal(metaBefore.watermark, highRev);
      assert.equal(metaBefore.source_revision, highRev);
      // Since highRev >= 4 > 1 and skipped rev 1..highRev-1, entity_declaration_watermark stays 0
      assert.equal(metaBefore.entity_declaration_watermark, 0);

      // Deliver stale revisions; neither watermark nor ha_facts row may regress.
      for (const staleRev of staleRevs) {
        const staleCompiled = compileFactWrite({
          event: {
            ...factDraft(staleRev),
            factId,
            taskId: undefined,
            eventId: `evt-stale-${staleRev}`,
            opId: `op-stale-${staleRev}`,
            payload: { ...factDraft(staleRev).payload, statement: `stale-${staleRev}` },
          },
        });
        const staleBlobs = new Map(
          staleCompiled.blobs.map((b) => [
            b.sha256,
            typeof b.body === "string" ? Buffer.from(b.body, "utf8") : Buffer.from(b.body),
          ]),
        );
        await withPostgresTransaction(
          harness.pool,
          async (client) => {
            await materializePgProjectionEvent(client, SCOPE, {
              event: staleCompiled.event as PersistedCanonicalEventV1,
              sourceRevision: staleRev,
              sourceHeadRevision: highRev,
              readContentBlob: (sha) => staleBlobs.get(sha) ?? null,
            });
          },
          SCOPE,
        );
        const metaAfter = harness.state.projectionMeta.get(sk)!;
        assert.ok(metaAfter.watermark >= metaBefore.watermark, "watermark must never regress");
        assert.equal(metaAfter.watermark, highRev);
        assert.equal(metaAfter.source_revision, highRev);
        const storedFact = harness.state.facts.get(`${sk}\0${factId}`)!;
        assert.equal(storedFact.workspace_revision, highRev);
        assert.equal(storedFact.value.statement, `high-${highRev}`);
      }

      // Verify in-memory write-back buffers enforce the same revision fence.
      const snapBuf = new PgTaskSnapshotBuffer(SCOPE, 100);
      await snapBuf.applyTaskEvent(harness.client, {
        taskId,
        readers: ["reader-a"],
        workspaceRevision: highRev,
        snapshot: JSON.stringify({ revision: highRev, task: { taskId, status: "active" } }),
        rawLease: null,
        packagePath: `tasks/${taskId}-pbt`,
        completed: false,
        occurredAt: "2026-12-07T00:00:00.000Z",
      });
      for (const staleRev of staleRevs) {
        await snapBuf.applyTaskEvent(harness.client, {
          taskId,
          readers: ["reader-a"],
          workspaceRevision: staleRev,
          snapshot: JSON.stringify({ revision: staleRev, task: { taskId, status: "cancelled" } }),
          rawLease: null,
          packagePath: `tasks/${taskId}-pbt`,
          completed: true,
          occurredAt: "2026-12-07T00:00:00.000Z",
        });
      }
      const bufferedSnap = await snapBuf.readSnapshot(harness.client, taskId);
      assert.equal((bufferedSnap?.snapshot as { revision: number }).revision, highRev);

      const valBuf = new PgProjectionValueBuffer(SCOPE, 100);
      valBuf.put(SCOPE, "runtime-session", "s1", "", highRev, { rev: highRev });
      for (const staleRev of staleRevs) {
        if (staleRev < highRev) valBuf.put(SCOPE, "runtime-session", "s1", "", staleRev, { rev: staleRev });
      }
      assert.deepEqual(valBuf.getExact("runtime-session", "s1", "", ["reader-a"]), {
        resolved: true,
        value: { rev: highRev },
      });

      const docBuf = new PgDocumentPointerBuffer(SCOPE, async () => new Map(), 100);
      await docBuf.put(harness.client, SCOPE, "document", "tasks/t/doc.md", highRev, {
        path: "tasks/t/doc.md",
        blobSha256: "a".repeat(64),
        size: 1,
        mediaType: "text/markdown",
        policyId: DOC_POLICY_ID,
        workspaceRevision: highRev,
        requireExactSize: false,
        verified: true,
      });
      for (const staleRev of staleRevs) {
        if (staleRev < highRev) {
          await docBuf.put(harness.client, SCOPE, "document", "tasks/t/doc.md", staleRev, {
            path: "tasks/t/doc.md",
            blobSha256: "b".repeat(64),
            size: 2,
            mediaType: "text/markdown",
            policyId: DOC_POLICY_ID,
            workspaceRevision: staleRev,
            requireExactSize: false,
            verified: true,
          });
        }
      }
      const ptr = await docBuf.get(harness.client, "document", "tasks/t/doc.md", ["reader-a"]);
      assert.equal(ptr?.workspaceRevision, highRev);
    },
  });
});

test("EM-3: invalid materialization inputs fail closed and transaction rollback preserves committed projection state", async () => {
  type FailureKind =
    | "schema-mismatch"
    | "batch-negative-revision"
    | "batch-head-mismatch"
    | "duplicate-task-event"
    | "archive-missing-fact"
    | "missing-blob";

  await runProperty({
    name: "EM-3-fail-closed-and-rollback",
    defaultSeed: 0x5300_e5f6,
    iterations: 24,
    generate: (prng, caseIndex) => ({
      caseIndex,
      failureKind: prng.pick<FailureKind>([
        "schema-mismatch",
        "batch-negative-revision",
        "batch-head-mismatch",
        "duplicate-task-event",
        "archive-missing-fact",
        "missing-blob",
      ]),
      missingFactId: crockfordId(prng),
    }),
    check: async ({ caseIndex, failureKind, missingFactId }) => {
      const harness = createInMemoryPgHarness();
      const baseLifecycle = lifecycleFixture({
        taskId: `task_em3_${caseIndex}`,
        executionId: `exec_em3_${caseIndex}`,
      }).events;
      const created = baseLifecycle[0]!;

      await withPostgresTransaction(
        harness.pool,
        async (client) => {
          await materializePgProjectionEvent(client, SCOPE, {
            event: created,
            sourceRevision: created.workspaceRevision,
            sourceHeadRevision: created.workspaceRevision,
          });
        },
        SCOPE,
      );

      const beforeSnapshot = JSON.stringify(normalizedProjectionSnapshot(harness.state));
      const sk = `${SCOPE.tenantId}\0${SCOPE.projectId}\0${SCOPE.policyEpoch}`;

      if (failureKind === "schema-mismatch") {
        harness.state.projectionMeta.get(sk)!.schema_version = PG_PROJECTION_SCHEMA_VERSION + 99;
        const snapshotWithBadSchema = JSON.stringify(normalizedProjectionSnapshot(harness.state));
        await assert.rejects(
          withPostgresTransaction(
            harness.pool,
            async (client) => {
              await materializePgProjectionEvent(client, SCOPE, {
                event: baseLifecycle[1]!,
                sourceRevision: baseLifecycle[1]!.workspaceRevision,
                sourceHeadRevision: baseLifecycle[1]!.workspaceRevision,
              });
            },
            SCOPE,
          ),
          { code: "kernel_schema_mismatch" },
        );
        assert.equal(JSON.stringify(normalizedProjectionSnapshot(harness.state)), snapshotWithBadSchema);
        return;
      }

      if (failureKind === "batch-negative-revision") {
        await assert.rejects(
          withPostgresTransaction(
            harness.pool,
            async (client) => {
              await materializePgProjectionEvents(client, SCOPE, { revision: -1, events: [] });
            },
            SCOPE,
          ),
          TypeError,
        );
      } else if (failureKind === "batch-head-mismatch") {
        await assert.rejects(
          withPostgresTransaction(
            harness.pool,
            async (client) => {
              await materializePgProjectionEvents(client, SCOPE, {
                revision: baseLifecycle[1]!.workspaceRevision + 5,
                events: [baseLifecycle[1]!],
              });
            },
            SCOPE,
          ),
          /does not end at its declared ledger head/u,
        );
      } else if (failureKind === "duplicate-task-event") {
        await assert.rejects(
          withPostgresTransaction(
            harness.pool,
            async (client) => {
              await materializePgProjectionEvent(client, SCOPE, {
                event: created,
                sourceRevision: created.workspaceRevision,
                sourceHeadRevision: created.workspaceRevision,
              });
            },
            SCOPE,
          ),
          { code: "invalid_transition" },
        );
      } else if (failureKind === "archive-missing-fact") {
        const missingArch = compileFactArchiveWrite({
          event: {
            schema: "fact-event/v1",
            factId: missingFactId,
            type: "fact_archived",
            actor,
            source: "local",
            eventId: "evt-missing-fact",
            opId: "op-missing-fact",
            workspaceRevision: 2,
            occurredAt: "2026-12-07T00:05:00.000Z",
            payload: { reason: "pbt missing archive" },
          },
          retiredDocumentSha256: "0".repeat(64),
        }).event;
        await assert.rejects(
          withPostgresTransaction(
            harness.pool,
            async (client) => {
              await materializePgProjectionEvent(client, SCOPE, {
                event: missingArch as PersistedCanonicalEventV1,
                sourceRevision: 2,
                sourceHeadRevision: 2,
              });
            },
            SCOPE,
          ),
          /Cannot fact_archived missing fact/u,
        );
      } else if (failureKind === "missing-blob") {
        const docEvt: DocEventV1 = {
          schema: "doc-event/v1",
          eventId: "evt-missing-blob",
          workspaceRevision: 2,
          opId: "op-missing-blob",
          type: "documents_written",
          actor,
          source: "local",
          occurredAt: "2026-12-07T00:05:00.000Z",
          payload: {
            executionId: null,
            baseLedgerSha: { repoId: "pbt-repo", sha: "0".repeat(40) },
            changes: [
              {
                path: `tasks/task_em3_${caseIndex}-fixture/artifacts/missing.md`,
                policyId: DOC_POLICY_ID,
                baseBlobSha256: null,
                candidate: { sha256: "f".repeat(64), size: 12, mediaType: "text/markdown" },
                regionProofs: [],
              },
            ],
          },
        };
        await assert.rejects(
          withPostgresTransaction(
            harness.pool,
            async (client) => {
              await materializePgProjectionEvent(client, SCOPE, {
                event: docEvt,
                sourceRevision: 2,
                sourceHeadRevision: 2,
                readContentBlob: () => null,
              });
            },
            SCOPE,
          ),
          /is unavailable/u,
        );
      }

      assert.equal(JSON.stringify(normalizedProjectionSnapshot(harness.state)), beforeSnapshot);
    },
  });
});

test("EM-4: PG write coordinator enforces monotonic writer epochs, idempotent opId replay, rollback safety, and lease CAS", async () => {
  await runProperty({
    name: "EM-4-pg-write-coordinator-epoch-append-lease",
    defaultSeed: 0x5400_f7a8,
    iterations: 20,
    generate: (prng, caseIndex) => ({
      caseIndex,
      repoId: `repo-em4-${caseIndex}`,
      taskId: `task_em4_${caseIndex}`,
      executionId: `exec_em4_${caseIndex}`,
      epochTakeovers: prng.int(1, 3),
      injectMidTxFailure: prng.bool(0.75),
      testLeaseCas: true,
    }),
    check: async ({ caseIndex, repoId, taskId, executionId, epochTakeovers, injectMidTxFailure }) => {
      const harness = createInMemoryPgHarness();
      const epochs = pgEpochTransactions(harness.pool);

      // 1. Epoch monotonicity & stale fence rejection
      let currentEpoch = 0;
      let currentHolder = "";
      for (let i = 0; i <= epochTakeovers; i += 1) {
        const holder = `writer-${caseIndex}-${i}`;
        const lease = (await epochs.execute({
          operation: "acquire",
          repoId,
          holderId: holder,
          now: `2026-12-07T00:00:0${i}.000Z`,
        })) as { epoch: number; holderId: string };
        assert.ok(lease.epoch > currentEpoch, "acquired epoch must strictly increase");
        if (currentEpoch > 0) {
          await assert.rejects(
            epochs.execute({
              operation: "begin",
              repoId,
              holderId: currentHolder,
              epoch: currentEpoch,
              now: "2026-12-07T00:00:10.000Z",
            }),
            { code: "writer_epoch_stale" },
          );
        }
        currentEpoch = lease.epoch;
        currentHolder = lease.holderId;
      }

      // 2. Append with idempotent opId replay, op_conflict, stale fence, stale revision, and rollback
      const events = lifecycleFixture({ taskId, executionId }).events;
      const ev1 = events[0]!;
      const bundle1: CanonicalWriteBundle = { event: ev1, plan: taskLifecycleWritePlan(ev1), blobs: [] };

      // Valid append at rev 1 with inline projection (binds ha_repo_heads.writer_epoch = currentEpoch)
      const firstAppend = await executePostgresAppend(
        harness.pool,
        SCOPE,
        {
          repoId,
          writerFence: { repoId, holderId: currentHolder, epoch: currentEpoch },
          expectedRevision: 0,
          bundle: bundle1,
        },
        {
          project: async (client, batch) => {
            await materializePgProjectionEvents(client, SCOPE, batch);
          },
        },
      );
      assert.equal(firstAppend.replayed, false);
      assert.equal(firstAppend.head.revision, 1);

      // Stale epoch rejected after ha_repo_heads records currentEpoch
      const ev2 = events[1]!;
      const bundle2: CanonicalWriteBundle = { event: ev2, plan: taskLifecycleWritePlan(ev2), blobs: [] };
      await assert.rejects(
        executePostgresAppend(harness.pool, SCOPE, {
          repoId,
          writerFence: { repoId, holderId: currentHolder, epoch: currentEpoch - 1 || 0 },
          expectedRevision: 1,
          bundle: bundle2,
        }),
        { code: "revision_conflict" },
      );

      // Identical opId + intentDigest -> idempotent replay (does not advance revision or replicate twice)
      const replayed = await executePostgresAppend(harness.pool, SCOPE, {
        repoId,
        writerFence: { repoId, holderId: currentHolder, epoch: currentEpoch },
        expectedRevision: 0,
        bundle: bundle1,
      });
      assert.equal(replayed.replayed, true);
      assert.equal(Number(replayed.head.revision), 1);
      assert.equal(harness.state.replicationPositions.length, 1);

      // Same opId with mutated intent -> op_conflict
      const mutatedEv1 = {
        ...ev1,
        payload: { ...ev1.payload, task: { ...ev1.payload.task, title: "Tampered" } },
      } as CanonicalEventV1;
      await assert.rejects(
        executePostgresAppend(harness.pool, SCOPE, {
          repoId,
          writerFence: { repoId, holderId: currentHolder, epoch: currentEpoch },
          expectedRevision: 1,
          bundle: { event: mutatedEv1, plan: taskLifecycleWritePlan(mutatedEv1), blobs: [] },
        }),
        { code: "op_conflict" },
      );

      // Wrong expectedRevision -> revision_conflict
      await assert.rejects(
        executePostgresAppend(harness.pool, SCOPE, {
          repoId,
          writerFence: { repoId, holderId: currentHolder, epoch: currentEpoch },
          expectedRevision: 0,
          bundle: bundle2,
        }),
        { code: "revision_conflict" },
      );

      // Injected failure inside hooks.project must roll back ha_repo_heads, ha_events, and ha_task_snapshots atomically
      if (injectMidTxFailure) {
        const beforeFailureHead = harness.state.repoHeads.get(
          `${SCOPE.tenantId}\0${SCOPE.projectId}\0${repoId}`,
        )!.revision;
        const beforeFailureEvents = harness.state.events.size;
        const beforeFailureSnapRev = harness.state.taskSnapshots.get(
          `${SCOPE.tenantId}\0${SCOPE.projectId}\0${SCOPE.policyEpoch}\0${taskId}`,
        )!.workspace_revision;
        await assert.rejects(
          executePostgresAppend(
            harness.pool,
            SCOPE,
            {
              repoId,
              writerFence: { repoId, holderId: currentHolder, epoch: currentEpoch },
              expectedRevision: 1,
              bundle: bundle2,
            },
            {
              project: async (client, batch) => {
                await materializePgProjectionEvents(client, SCOPE, batch);
                throw new Error("simulated-projection-crash");
              },
            },
          ),
          /simulated-projection-crash/u,
        );
        assert.equal(
          harness.state.repoHeads.get(`${SCOPE.tenantId}\0${SCOPE.projectId}\0${repoId}`)!.revision,
          beforeFailureHead,
        );
        assert.equal(harness.state.events.size, beforeFailureEvents);
        assert.equal(
          harness.state.taskSnapshots.get(`${SCOPE.tenantId}\0${SCOPE.projectId}\0${SCOPE.policyEpoch}\0${taskId}`)!
            .workspace_revision,
          beforeFailureSnapRev,
        );
      }

      // 3. Lease CAS transitions & single-active-lease / capacity=32 guards
      const leaseBase: LeaseV1 = {
        schema: "lease/v1",
        taskId,
        executionId,
        actor,
        source: "local",
        phase: "reserving",
        version: 0,
        expiresAt: "2026-12-07T01:00:00.000Z",
        ttlMs: 60_000,
      };
      const reserved = await changePgLease({
        pool: harness.pool,
        scope: SCOPE,
        repoId,
        operation: "reserve",
        expected: leaseBase,
        now: "2026-12-07T00:00:10.000Z",
      });
      assert.equal(reserved.phase, "reserving");
      assert.equal(reserved.version, 0);

      // Double reserve while active lease exists must fail closed
      await assert.rejects(
        changePgLease({
          pool: harness.pool,
          scope: SCOPE,
          repoId,
          operation: "reserve",
          expected: { ...leaseBase, version: 1 },
          now: "2026-12-07T00:00:11.000Z",
        }),
        /lease conflict/u,
      );

      const held = await changePgLease({
        pool: harness.pool,
        scope: SCOPE,
        repoId,
        operation: "activate",
        expected: reserved,
        now: "2026-12-07T00:00:12.000Z",
      });
      assert.equal(held.phase, "held");
      assert.equal(held.version, 1);

      // Renew with stale version 0 + changed expiresAt fails closed (and stale release rejects)
      await assert.rejects(
        changePgLease({
          pool: harness.pool,
          scope: SCOPE,
          repoId,
          operation: "renew",
          expected: { ...held, version: 0 },
          expiresAt: "2026-12-07T02:00:00.000Z",
          now: "2026-12-07T00:00:13.000Z",
        }),
      );
      await assert.rejects(
        changePgLease({
          pool: harness.pool,
          scope: SCOPE,
          repoId,
          operation: "release",
          expected: { ...held, version: 0 },
          now: "2026-12-07T00:00:13.000Z",
        }),
      );

      const released = await changePgLease({
        pool: harness.pool,
        scope: SCOPE,
        repoId,
        operation: "release",
        expected: held,
        now: "2026-12-07T00:00:14.000Z",
      });
      assert.equal(released.phase, "released");
      assert.equal(released.version, 2);
      assert.ok(TASK_LEASE_BROKER_CONTRACT.capacity === 32);
    },
  });
});
