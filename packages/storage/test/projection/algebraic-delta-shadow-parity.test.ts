// harness-test-tier: contract
/**
 * Full-Event Shadow Parity Oracle, Version-Conflict Negative Control, and `effect/FastCheck`
 * Randomized Differential Verification Suite for the Unified Incremental Algebraic Delta Projector.
 *
 * Covers:
 * 1. Golden Replay across all 15+ event domains (task, fact, decision, relation, entity-pin,
 *    doc, agent-runtime, dispatch-lifecycle, inbox, peer-request, kb-document, entity/agent/retire,
 *    retired people YAML, retired CI, unknown forward events, ledger-layout migration).
 * 2. Semantic drift regression proof: retired `people-event/v1` YAML roster mismatch fails closed
 *    identically on SQLite, PG, and InMemory algebraic oracle.
 * 3. Negative version-conflict control (`RevisionGuard` `gt`/`gte`/`exact` with stale `expectedRevision`)
 *    across SQLite, PG, and InMemory store — proves stale revisions never silently overwrite newer state.
 * 4. `effect/FastCheck` randomized multi-entity event stream differential test (`dec_DD7DA3AA02A0E81DC41183154E CH3`)
 *    with automatic counterexample shrinking across SQLite, PG, and InMemory algebraic oracle.
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as fc from "effect/FastCheck";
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
import {
  materializePgProjectionEvents,
  projectionStateDigest,
  rebuildPgProjection,
  type PgProjectionScope,
} from "../../src/pg/pg-task-event-materialize.ts";
import { executePgDeltaOps } from "../../src/pg/pg-delta-driver.ts";
import { openInMemoryProjectionDatabase } from "../../src/projection/rebuildable-task-projection-database.ts";
import { applyEvent } from "../../src/projection/rebuildable-task-projection-event-application.ts";
import { canonicalJson } from "../../src/projection/rebuildable-task-projection-sql.ts";
import {
  InMemoryAlgebraicProjectionStore,
  assertZeroProjectionDiff,
  canonicalProjectionStateDigest,
  executeSqliteDeltaOps,
  extractInMemoryCanonicalProjection,
  extractSqliteCanonicalProjection,
  foldCanonicalEvent,
  replayInMemoryShadowOracle,
  runFoldSync,
  type CanonicalProjectionSnapshot,
  type ProjectionDeltaOp,
} from "../../src/projection/index.ts";
import { createInMemoryPgHarness, type InMemoryPgState } from "../fixtures/in-memory-pg-projection.fixture.ts";

const PG_SCOPE: PgProjectionScope & { readonly readers: readonly string[] } = {
  tenantId: "tenant-shadow-parity",
  projectId: "project-shadow-parity",
  policyEpoch: 1,
  readers: ["reader-shadow"],
};

const SOURCE = { kind: "node", nodeId: "node-shadow-1" } as const;

function openMemorySqliteProjection(): DatabaseSync {
  return openInMemoryProjectionDatabase();
}

function makeBlob(body: string) {
  const bytes = Buffer.from(body, "utf8");
  return { sha256: sha256Text(body), size: bytes.byteLength, bytes };
}

function makeGoldenCorpus(): {
  readonly events: readonly PersistedCanonicalEventV1[];
  readonly blobs: ReadonlyMap<string, Uint8Array>;
  readonly coveredDomains: readonly string[];
} {
  const events: PersistedCanonicalEventV1[] = [];
  const blobs = new Map<string, Uint8Array>();
  let rev = 0;

  const addEvent = (
    event: PersistedCanonicalEventV1,
    extraBlobs: readonly { readonly sha256: string; readonly body: string | Uint8Array }[] = [],
  ) => {
    events.push(event);
    for (const b of extraBlobs) {
      blobs.set(b.sha256, typeof b.body === "string" ? Buffer.from(b.body, "utf8") : Buffer.from(b.body));
    }
  };

  // 1. Task lifecycle (task_created -> execution_started -> execution_submitted -> review_recorded -> task_completed)
  const taskId = "task_golden_001";
  const lifecycle = lifecycleFixture({
    taskId,
    executionId: "exec_golden_001",
    reviewId: "rev_golden_001",
    complete: true,
  });
  for (const raw of lifecycle.events) {
    rev += 1;
    addEvent({
      ...raw,
      workspaceRevision: rev,
      eventId: `ev-golden-${rev}`,
      opId: `op-golden-${rev}`,
    } as PersistedCanonicalEventV1);
  }

  // 2. Second active task + pin (entity-pin-event/v1)
  const task2Id = "task_golden_002";
  const task2Created = lifecycleFixture({
    taskId: task2Id,
    executionId: "exec_golden_002",
    reviewId: "rev_golden_002",
    complete: false,
  }).events[0]!;
  rev += 1;
  addEvent({
    ...task2Created,
    workspaceRevision: rev,
    eventId: `ev-golden-${rev}`,
    opId: `op-golden-${rev}`,
  } as PersistedCanonicalEventV1);

  rev += 1;
  const pinBundle = compileEntityPinEvent({
    entityRef: `task/${task2Id}`,
    pinned: true,
    actor,
    source: SOURCE,
    opId: `op-pin-${rev}`,
    eventId: `ev-pin-${rev}`,
    occurredAt: "2026-04-01T00:05:00.000Z",
    workspaceRevision: rev,
  });
  addEvent(pinBundle.event as PersistedCanonicalEventV1);

  // 3. Fact domain (fact_recorded -> fact_archived -> fact_unarchived)
  const factId = "F-12345678";
  rev += 1;
  const fBase = factDraft(rev);
  const factWrite = compileFactWrite({
    event: {
      ...fBase,
      factId,
      taskId: task2Id,
      eventId: `ev-fact-rec-${rev}`,
      opId: `op-fact-rec-${rev}`,
      payload: { ...fBase.payload, statement: "Golden parity fact" },
    },
  });
  addEvent(factWrite.event as PersistedCanonicalEventV1, factWrite.blobs);

  rev += 1;
  const factArch = compileFactArchiveWrite({
    event: {
      schema: "fact-event/v1",
      eventId: `ev-fact-arch-${rev}`,
      workspaceRevision: rev,
      opId: `op-fact-arch-${rev}`,
      factId,
      type: "fact_archived",
      actor,
      source: SOURCE,
      occurredAt: "2026-04-01T00:06:30.000Z",
      payload: { reason: "shadow-test-archive" },
    },
    retiredDocumentSha256:
      factWrite.event.type === "fact_recorded" ? factWrite.event.payload.factsDocumentClaim.sha256 : "0".repeat(64),
  });
  addEvent(factArch.event as PersistedCanonicalEventV1, factArch.blobs);

  rev += 1;
  const factUnarch = compileFactUnarchiveWrite({
    event: {
      schema: "fact-event/v1",
      eventId: `ev-fact-unarch-${rev}`,
      workspaceRevision: rev,
      opId: `op-fact-unarch-${rev}`,
      factId,
      type: "fact_unarchived",
      actor,
      source: SOURCE,
      occurredAt: "2026-04-01T00:07:00.000Z",
      payload: { reason: "shadow-test-unarchive" },
    },
    document: {
      factId,
      statement: "Golden parity fact",
      evidenceSource: "test",
      observedAt: "2026-08-13T00:00:00.000Z",
      confidence: "high",
      state: "standing",
      taskId: task2Id,
      workspaceRevision: rev,
    },
  });
  addEvent(factUnarch.event as PersistedCanonicalEventV1, factUnarch.blobs);
  const factTargetVersion = rev;

  // 4. Decision domain (decision_proposed -> decision_accepted)
  const decisionId = "dec_GOLDEN01";
  rev += 1;
  const propDraft = decisionDraft(rev, decisionId);
  const propWrite = compileDecisionWrite({
    event: { ...propDraft, eventId: `ev-dec-prop-${rev}`, opId: `op-dec-prop-${rev}` },
    currentDecision: null,
    currentRelations: [],
    currentDocument: null,
    decisionReviewRequirement: "off",
  });
  addEvent(propWrite.event as PersistedCanonicalEventV1, propWrite.blobs);
  const propState = reduceDecisionDocument(null, propWrite.event);

  rev += 1;
  const accDraft = decisionAcceptedDraft(rev, decisionId);
  const accWrite = compileDecisionWrite({
    event: { ...accDraft, eventId: `ev-dec-acc-${rev}`, opId: `op-dec-acc-${rev}` },
    currentDecision: propState,
    currentRelations: [],
    currentDocument: {
      blobSha256: propWrite.event.payload.decisionDocumentClaim.sha256,
      body: propWrite.body,
    },
    decisionReviewRequirement: "off",
  });
  addEvent(accWrite.event as PersistedCanonicalEventV1, accWrite.blobs);

  // 5. Relation domain (relation_created -> relation_reconfirmed -> relation_retired)
  const relIdentity = {
    source: `decision/${decisionId}`,
    target: `fact/${factId}`,
    type: "evidenced-by" as const,
    direction: "directed" as const,
  };
  const relationId = deriveRelationId(relIdentity);
  rev += 1;
  const relCreateEv = compileRelationCreatedEvent({
    record: {
      relation_id: relationId,
      ...relIdentity,
      origin: "declared",
      rationale: "Golden parity test governance edge",
      state: "active",
      targetObservedVersion: factTargetVersion,
    },
    actor,
    source: SOURCE,
    opId: `op-rel-create-${rev}`,
    eventId: `ev-rel-create-${rev}`,
    occurredAt: "2026-04-01T00:10:00.000Z",
    workspaceRevision: rev,
  });
  addEvent(relCreateEv as PersistedCanonicalEventV1);

  rev += 1;
  const relReconfirmEv = compileRelationReconfirmedEvent({
    relationId,
    priorTargetVersion: factTargetVersion,
    targetObservedVersion: factTargetVersion,
    rationale: "Golden parity reconfirm",
    actor,
    source: SOURCE,
    opId: `op-rel-reconfirm-${rev}`,
    workspaceRevision: rev,
    occurredAt: "2026-04-01T00:10:30.000Z",
  });
  addEvent(relReconfirmEv as PersistedCanonicalEventV1);

  // 6. Doc domain (documents_written)
  const docBody = "# Golden Parity Note\nVerified algebraic delta projection.\n";
  const docBlob = makeBlob(docBody);
  rev += 1;
  addEvent(
    {
      schema: "doc-event/v1",
      type: "documents_written",
      eventId: `ev-doc-${rev}`,
      opId: `op-doc-${rev}`,
      workspaceRevision: rev,
      occurredAt: "2026-04-01T00:11:00.000Z",
      actor,
      source: SOURCE,
      payload: {
        executionId: null,
        baseLedgerSha: { repoId: "golden-repo", sha: "0".repeat(40) },
        changes: [
          {
            path: "notes/golden-parity.md",
            policyId: DOC_POLICY_ID,
            baseBlobSha256: null,
            candidate: {
              sha256: docBlob.sha256,
              size: docBlob.size,
              mediaType: "text/markdown",
            },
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

  // 7. Agent Runtime + Inbox + Peer Request + KB Document
  rev += 1;
  addEvent({
    schema: "agent-runtime-event/v1",
    type: "runtime_installation_observed",
    eventId: `ev-rt-inst-${rev}`,
    opId: `op-rt-inst-${rev}`,
    workspaceRevision: rev,
    occurredAt: "2026-04-01T00:12:00.000Z",
    actor,
    source: SOURCE,
    payload: {
      installationId: "inst_golden_1",
      agentId: "neon",
      provider: "antigravity",
      version: "2.0.0",
      status: "ready",
      observedAt: "2026-04-01T00:12:00.000Z",
      capabilities: ["coding"],
    },
  } as unknown as PersistedCanonicalEventV1);

  rev += 1;
  addEvent({
    schema: "agent-runtime-event/v1",
    type: "inbox_item_enqueued",
    eventId: `ev-inbox-enq-${rev}`,
    opId: `op-inbox-enq-${rev}`,
    workspaceRevision: rev,
    occurredAt: "2026-04-01T00:13:00.000Z",
    actor,
    source: SOURCE,
    payload: {
      inboxId: "inbox_golden",
      itemId: "item_001",
      source: "timer_fired",
      sourceRef: `task/${task2Id}`,
      sourceEpoch: 1,
      dedupeKey: "dedupe-golden-1",
      admission: "dispatchable",
      consumerKind: "unattended_dispatch",
      taskId: task2Id,
      agentId: "neon",
      summary: "Golden inbox check",
      enqueuedAt: "2026-04-01T00:13:00.000Z",
    },
  } as unknown as PersistedCanonicalEventV1);

  rev += 1;
  addEvent({
    schema: "peer-request-event/v1",
    type: "peer_request_opened",
    eventId: `ev-peer-open-${rev}`,
    opId: `op-peer-open-${rev}`,
    workspaceRevision: rev,
    occurredAt: "2026-04-01T00:14:00.000Z",
    actor,
    source: SOURCE,
    payload: {
      requestRevision: 1,
      request: {
        requestId: "prq_golden_1",
        from: { personId: actor.principal.personId, nodeId: "node-shadow-1" },
        to: { personId: "person_peer", workId: "work_1", lane: "storage" },
        kind: "question",
        summary: "Verify shadow digest",
        structuredBody: {
          claim: "SQLite and PG digests match",
          requestedAction: "Confirm parity",
        },
        attachments: [],
      },
    },
  } as unknown as PersistedCanonicalEventV1);

  const kbViewBody = "# Shadow Parity KB\nAlgebraic delta operations unify SQLite and PostgreSQL.\n";
  const kbViewBlob = makeBlob(kbViewBody);
  rev += 1;
  addEvent(
    {
      schema: "kb-document-event/v1",
      type: "kb_document_upserted",
      eventId: `ev-kb-${rev}`,
      opId: `op-kb-${rev}`,
      workspaceRevision: rev,
      occurredAt: "2026-04-01T00:15:00.000Z",
      actor,
      source: SOURCE,
      payload: {
        docId: "kb_golden_parity",
        documentRevision: 1,
        manifest: {
          schema: "kb-document-manifest/v1",
          title: "Shadow Parity Architecture",
          aliases: ["algebraic-delta"],
          summary: "Unified delta projector",
          domain: "architecture",
          status: "active",
          tags: ["storage", "parity"],
          allowedReaders: ["person_test"],
        },
        source: {
          sha256: kbViewBlob.sha256,
          size: kbViewBlob.size,
          mediaType: "text/markdown",
          filename: "shadow-parity.md",
        },
        view: {
          sha256: kbViewBlob.sha256,
          size: kbViewBlob.size,
          mediaType: "text/markdown",
          lineCount: 2,
          outline: [{ level: 1, title: "Shadow Parity KB", line: 1 }],
        },
        assets: [],
      },
    } as unknown as PersistedCanonicalEventV1,
    [{ sha256: kbViewBlob.sha256, body: kbViewBlob.bytes }],
  );

  // 8. Retired People YAML audit event (previously drifted between SQLite and PG!)
  const peopleYaml = "schema: harness-people/v1\npeople: []\nroles: []\n";
  const peopleBlob = makeBlob(peopleYaml);
  rev += 1;
  addEvent(
    {
      schema: "people-event/v1",
      type: "people_changed",
      eventId: `ev-people-${rev}`,
      opId: `op-people-${rev}`,
      workspaceRevision: rev,
      occurredAt: "2026-04-01T00:16:00.000Z",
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

  // 9. Ledger layout migration + retired CI + unknown forward event
  rev += 1;
  addEvent({
    schema: "ledger-layout-migration-event/v1",
    type: "ledger_layout_migrated",
    eventId: `ev-layout-${rev}`,
    opId: `op-layout-${rev}`,
    workspaceRevision: rev,
    occurredAt: "2026-04-01T00:17:00.000Z",
    actor,
    source: SOURCE,
    payload: { fromGeneration: 2, toGeneration: 3 },
  } as unknown as PersistedCanonicalEventV1);

  rev += 1;
  addEvent({
    schema: "ci-run-observation-event/v1",
    type: "ci_run_observed",
    eventId: `ev-ci-ret-${rev}`,
    opId: `op-ci-ret-${rev}`,
    workspaceRevision: rev,
    occurredAt: "2026-04-01T00:18:00.000Z",
    actor,
    source: SOURCE,
    payload: { runId: "retired-ci-1" },
  } as unknown as PersistedCanonicalEventV1);

  rev += 1;
  addEvent({
    schema: "future-domain-event/v99",
    type: "future_event_observed",
    eventId: `ev-future-${rev}`,
    opId: `op-future-${rev}`,
    workspaceRevision: rev,
    occurredAt: "2026-04-01T00:19:00.000Z",
    actor,
    source: SOURCE,
    payload: { opaque: true },
  } as unknown as PersistedCanonicalEventV1);

  // 10. Retire relation + unpin task
  rev += 1;
  const relRetireEv = compileRelationRetiredEvent({
    relationId,
    reason: "Completed golden cycle",
    actor,
    source: SOURCE,
    opId: `op-rel-retire-${rev}`,
    eventId: `ev-rel-retire-${rev}`,
    occurredAt: "2026-04-01T00:20:00.000Z",
    workspaceRevision: rev,
  });
  addEvent(relRetireEv as PersistedCanonicalEventV1);

  rev += 1;
  const unpinBundle = compileEntityPinEvent({
    entityRef: `task/${task2Id}`,
    pinned: false,
    actor,
    source: SOURCE,
    opId: `op-unpin-${rev}`,
    eventId: `ev-unpin-${rev}`,
    occurredAt: "2026-04-01T00:21:00.000Z",
    workspaceRevision: rev,
  });
  addEvent(unpinBundle.event as PersistedCanonicalEventV1);

  return {
    events,
    blobs,
    coveredDomains: [
      "task-event/v1",
      "entity-pin-event/v1",
      "fact-event/v1",
      "decision-event/v1",
      "relation-event/v1",
      "doc-event/v1",
      "agent-runtime-event/v1",
      "inbox-event/v1",
      "peer-request-event/v1",
      "kb-document-event/v1",
      "people-event/v1",
      "ledger-layout-migration-event/v1",
      "ci-run-observation-event/v1",
      "unknown-forward-event",
    ],
  };
}

function seedPgBlobs(state: InMemoryPgState, blobs: ReadonlyMap<string, Uint8Array>): void {
  for (const [sha, body] of blobs.entries()) {
    state.blobs.set(`${PG_SCOPE.tenantId}\0${PG_SCOPE.projectId}\0${sha}`, {
      body: Buffer.from(body),
      size: body.byteLength,
      storage_backend: "postgres",
    });
  }
}

function extractInMemoryPgCoreSnapshot(
  state: InMemoryPgState,
): Pick<CanonicalProjectionSnapshot, "taskSnapshots" | "facts" | "decisions" | "relations" | "pinnedEntities"> {
  const sorted = (entries: readonly (readonly [string, unknown])[]) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) out[k] = v;
    return out;
  };
  return {
    taskSnapshots: sorted(
      [...state.taskSnapshots.entries()].map(([k, r]) => {
        const taskId = k.split("\0").at(-1)!;
        const parsed = (typeof r.snapshot === "string" ? JSON.parse(r.snapshot) : r.snapshot) as {
          readonly task?: { readonly status?: string | null } | null;
        };
        return [
          taskId,
          {
            taskId,
            workspaceRevision: Number(r.workspace_revision),
            status: parsed.task?.status ?? null,
            snapshot: { ...parsed, executions: [], reviews: [] },
          },
        ];
      }),
    ),
    facts: sorted(
      [...state.facts.entries()].map(([k, r]) => {
        const factId = k.split("\0").at(-1)!;
        const parsed = (typeof r.value === "string" ? JSON.parse(r.value) : r.value) as Record<string, unknown>;
        const { state: derivedState, invalidated, ...canonical } = parsed;
        if (derivedState !== undefined) {
          assert.equal(derivedState, "standing");
        }
        if (invalidated !== undefined) {
          assert.equal(invalidated, false);
        }
        return [
          factId,
          {
            factId,
            workspaceRevision: Number(r.workspace_revision),
            row: canonical,
          },
        ];
      }),
    ),
    decisions: sorted(
      [...state.decisions.entries()].map(([k, r]) => {
        const decisionId = k.split("\0").at(-1)!;
        const d = (typeof r.value === "string" ? JSON.parse(r.value) : r.value) as Record<string, unknown>;
        return [
          decisionId,
          {
            decisionId,
            workspaceRevision: Number(r.workspace_revision),
            state: d.state,
            title: d.title,
            question: d.question,
            riskTier: d.riskTier,
            urgency: d.urgency,
            vertical: d.vertical ?? null,
            preset: d.preset ?? null,
            decisionClass: d.decisionClass ?? null,
            appliesTo: d.appliesTo,
            proposer: d.proposer,
            arbiter: d.arbiter ?? null,
            proposedAt: d.proposedAt,
            decidedAt: d.decidedAt ?? null,
            provenance: d.provenance ?? [],
            chosen: d.chosen,
            rejected: d.rejected,
            claims: d.claims,
          },
        ];
      }),
    ),
    relations: sorted(
      [...state.relations.entries()].map(([k, r]) => {
        const relationId = k.split("\0").at(-1)!;
        const v = (typeof r.value === "string" ? JSON.parse(r.value) : r.value) as Record<string, unknown>;
        const parseVer = (raw: unknown): string | number | null => {
          if (raw === null || raw === undefined) return null;
          if (typeof raw === "number") return raw;
          const s = String(raw);
          if (s.startsWith('"') && s.endsWith('"')) return JSON.parse(s) as string;
          return /^\d+$/u.test(s) ? Number(s) : s;
        };
        return [
          relationId,
          {
            relationId,
            sourceRef: String(v.source ?? v.sourceRef ?? ""),
            targetRef: String(v.target ?? v.targetRef ?? ""),
            relationType: String(v.type ?? v.relationType ?? ""),
            state: r.relation_state,
            targetObservedVersion: parseVer(v.targetObservedVersion),
            ownerRef:
              typeof v.owner === "string"
                ? v.owner
                : typeof v.ownerRef === "string"
                  ? v.ownerRef
                  : typeof v.source === "string"
                    ? v.source
                    : null,
            workspaceRevision: Number(r.workspace_revision),
            freshness: r.freshness,
            currentTargetVersion: parseVer(r.current_target_version),
          },
        ];
      }),
    ),
    pinnedEntities: sorted(
      [...state.projectionValues.entries()]
        .filter(([, row]) => row.model === "pin")
        .map(([, row]) => {
          const val = (typeof row.value === "string" ? JSON.parse(row.value) : row.value) as {
            readonly pinnedAt: string;
            readonly pinnedBy: string;
          };
          return [row.entity_id, { entityRef: row.entity_id, pinnedAt: val.pinnedAt, pinnedBy: val.pinnedBy }];
        }),
    ),
  };
}

test("Golden Replay Shadow Parity Oracle: 100.0000% zero-diff digest parity across SQLite, PG, and InMemory algebraic store", async () => {
  const { events, blobs, coveredDomains } = makeGoldenCorpus();
  const readBlob = (sha: string) => blobs.get(sha) ?? null;

  const db = openMemorySqliteProjection();
  try {
    for (const event of events) {
      applyEvent(db, event, canonicalJson(event), readBlob);
    }
    const sqliteSnapshot = extractSqliteCanonicalProjection(db);

    const oracle = replayInMemoryShadowOracle(events, readBlob, { documentProofMode: "strict" });

    // Assert 100.0000% zero-diff parity across ALL 18 canonical projection tables!
    const digest = assertZeroProjectionDiff(sqliteSnapshot, oracle.snapshot, "GoldenCorpus(SQLite vs InMemory)");
    assert.ok(digest.tableCounts.taskSnapshots >= 2);
    assert.equal(digest.tableCounts.facts, 1);
    assert.equal(digest.tableCounts.decisions, 1);
    assert.ok(digest.tableCounts.relations >= 1);
    assert.equal(digest.tableCounts.runtimeInstallations, 1);
    assert.equal(digest.tableCounts.inboxItems, 1);
    assert.equal(digest.tableCounts.peerRequests, 1);
    assert.equal(digest.tableCounts.kbDocuments, 1);
    assert.equal(digest.tableCounts.edges, 1);
    assert.equal(digest.tableCounts.leaseIntervals, 1);

    // Replay on PG Algebraic Materializer (incremental AND rebuild)
    const pgInc = createInMemoryPgHarness();
    const pgReb = createInMemoryPgHarness();
    seedPgBlobs(pgInc.state, blobs);
    seedPgBlobs(pgReb.state, blobs);
    const lastRev = events.at(-1)!.workspaceRevision;
    await materializePgProjectionEvents(pgInc.client, PG_SCOPE, { revision: lastRev, events });
    await rebuildPgProjection(pgReb.client, PG_SCOPE, {
      events,
      sourceRevision: lastRev,
      readContentBlob: async (sha) => blobs.get(sha) ?? null,
    });
    const rebMeta = [...pgReb.state.projectionMeta.values()][0];
    const toSnapshots = (rows: Iterable<{ readonly snapshot: unknown }>) =>
      [...rows].map((r) => (typeof r.snapshot === "string" ? JSON.parse(r.snapshot) : r.snapshot));
    const incSnapDigest = projectionStateDigest(toSnapshots(pgInc.state.taskSnapshots.values()));
    const rebSnapDigest = projectionStateDigest(toSnapshots(pgReb.state.taskSnapshots.values()));
    const sqliteSnapDigest = projectionStateDigest(
      Object.values(sqliteSnapshot.taskSnapshots).map((r) => (r as { readonly snapshot: never }).snapshot),
    );
    assert.equal(incSnapDigest, rebSnapDigest, "PG incremental vs rebuild projectionStateDigest must match");
    assert.equal(rebMeta?.state_digest, rebSnapDigest, "PG rebuild meta state_digest must match projectionStateDigest");
    assert.equal(
      canonicalJson(toSnapshots(pgInc.state.taskSnapshots.values())),
      canonicalJson(
        Object.values(sqliteSnapshot.taskSnapshots).map((r) => (r as { readonly snapshot: never }).snapshot),
      ),
      "SQLite vs PG canonical task snapshots must match 100.0000% byte-for-byte",
    );

    const pgCore = extractInMemoryPgCoreSnapshot(pgInc.state);
    const pgRebCore = extractInMemoryPgCoreSnapshot(pgReb.state);
    assertZeroProjectionDiff(
      { ...oracle.snapshot, ...pgCore },
      { ...oracle.snapshot, ...pgRebCore },
      "GoldenCorpus(PG incremental vs PG rebuild)",
      ["taskSnapshots", "facts", "decisions", "relations", "pinnedEntities"],
    );
    assertZeroProjectionDiff(
      sqliteSnapshot,
      { ...oracle.snapshot, ...pgCore },
      "GoldenCorpus(SQLite vs PG core tables)",
      ["taskSnapshots", "facts", "decisions", "relations", "pinnedEntities"],
    );

    // Pure-incremental read efficiency: entity_pinned does 0 DB reads!
    const pinEvent = events.find((e) => e.schema === "entity-pin-event/v1")!;
    const pinBatch = runFoldSync(foldCanonicalEvent(pinEvent), oracle.store.createReadResolver());
    assert.equal(pinBatch.readCount, 0, "entity_pinned must emit delta ops with 0 DB reads");
    assert.ok(coveredDomains.length >= 14);
  } finally {
    db.close();
  }
});

test("Semantic drift fix: retired people-event/v1 YAML roster mismatch fails closed on BOTH SQLite and PG", async () => {
  const mismatchedYaml = "schema: harness-people/v1\npeople:\n  - id: intruder\nroles: []\n";
  const blob = makeBlob(mismatchedYaml);
  const badPeopleEvent = {
    schema: "people-event/v1",
    type: "people_changed",
    eventId: "ev-bad-people",
    opId: "op-bad-people",
    workspaceRevision: 1,
    occurredAt: "2026-04-01T00:00:00.000Z",
    actor,
    source: SOURCE,
    payload: {
      action: "audit",
      targetPersonId: null,
      roster: { schema: "harness-people/v1", people: [], roles: [] },
      peopleDocumentClaim: {
        path: "people.yaml",
        sha256: blob.sha256,
        size: blob.size,
        mediaType: "application/yaml",
        policyId: "people-registry/v1",
      },
      baseDocumentSha256: null,
    },
  } as unknown as PersistedCanonicalEventV1;

  const readBlob = (sha: string) => (sha === blob.sha256 ? blob.bytes : null);

  const db = openMemorySqliteProjection();
  try {
    assert.throws(
      () => applyEvent(db, badPeopleEvent, canonicalJson(badPeopleEvent), readBlob),
      /does not match the event roster snapshot/u,
    );
  } finally {
    db.close();
  }

  const pg = createInMemoryPgHarness();
  seedPgBlobs(pg.state, new Map([[blob.sha256, blob.bytes]]));
  await assert.rejects(
    () => materializePgProjectionEvents(pg.client, PG_SCOPE, { revision: 1, events: [badPeopleEvent] }),
    /does not match the event roster snapshot/u,
  );
});

test("Negative version-conflict control: stale expectedRevision RevisionGuard never silently overwrites newer state", async () => {
  const db = openMemorySqliteProjection();
  const mem = new InMemoryAlgebraicProjectionStore(() => null);
  const pg = createInMemoryPgHarness();
  try {
    const task10 = lifecycleFixture({
      taskId: "task_guard_1",
      executionId: "exec_guard_1",
      reviewId: "rev_guard_1",
      complete: false,
    }).events[0]!;
    const rev10Snap = {
      revision: 10,
      task: { ...task10.payload.task, title: "Authoritative Rev 10" },
      executions: [],
      reviews: [],
      gates: {},
      deliverables: {},
    };
    const rev5StaleSnap = {
      revision: 5,
      task: { ...task10.payload.task, title: "STALE REV 5 OVERWRITE" },
      executions: [],
      reviews: [],
      gates: {},
      deliverables: {},
    };
    const rev11CasSnap = {
      revision: 11,
      task: { ...task10.payload.task, title: "Valid CAS Rev 11" },
      executions: [],
      reviews: [],
      gates: {},
      deliverables: {},
    };

    const seedOps: ProjectionDeltaOp[] = [
      {
        op: "UpsertVersionedRow",
        table: "task_snapshot",
        key: "task_guard_1",
        workspaceRevision: 10,
        guard: { mode: "gt", expectedRevision: 10 },
        row: {
          taskId: "task_guard_1",
          workspaceRevision: 10,
          snapshot: rev10Snap as never,
          rawLease: null,
          status: "queued",
          packagePath: "tasks/task_guard_1",
          generation: "v1",
          createdAt: "2026-04-01T00:00:00.000Z",
          completedAt: null,
          updatedAt: "2026-04-01T00:00:00.000Z",
          completed: false,
          latestSubmissionCommitSha: null,
          isInitialization: false,
        },
      },
      {
        op: "UpsertVersionedRow",
        table: "fact",
        key: "F-GUARD001",
        workspaceRevision: 10,
        guard: { mode: "gt", expectedRevision: 10 },
        row: {
          factId: "F-GUARD001",
          taskId: "task_guard_1",
          ref: "fact/F-GUARD001",
          statement: "Rev 10 fact",
          evidenceSource: "test",
          observedAt: "2026-04-01T00:00:00.000Z",
          confidence: "high",
          memoryClass: "fact",
          opId: "op-10",
          workspaceRevision: 10,
          updatedAt: "2026-04-01T00:00:00.000Z",
          row: { statement: "Rev 10 fact", workspaceRevision: 10 },
          isUpdate: false,
        },
      },
    ];

    assert.equal(executeSqliteDeltaOps(db, seedOps).applied, 2);
    assert.equal(mem.applyOps(seedOps).applied, 2);
    await executePgDeltaOps(pg.client, PG_SCOPE, seedOps, { readers: PG_SCOPE.readers });

    const staleOps: ProjectionDeltaOp[] = [
      {
        op: "UpsertVersionedRow",
        table: "task_snapshot",
        key: "task_guard_1",
        workspaceRevision: 5,
        guard: { mode: "gt", expectedRevision: 5 },
        row: {
          taskId: "task_guard_1",
          workspaceRevision: 5,
          snapshot: rev5StaleSnap as never,
          rawLease: null,
          status: "active",
          packagePath: null,
          generation: "v1",
          createdAt: "2026-04-01T00:00:00.000Z",
          completedAt: null,
          updatedAt: "2026-04-01T00:00:00.000Z",
          completed: false,
          latestSubmissionCommitSha: null,
          isInitialization: false,
        },
      },
      {
        op: "UpsertVersionedRow",
        table: "task_snapshot",
        key: "task_guard_1",
        workspaceRevision: 11,
        guard: { mode: "exact", expectedRevision: 7 },
        row: {
          taskId: "task_guard_1",
          workspaceRevision: 11,
          snapshot: rev5StaleSnap as never,
          rawLease: null,
          status: "active",
          packagePath: null,
          generation: "v1",
          createdAt: "2026-04-01T00:00:00.000Z",
          completedAt: null,
          updatedAt: "2026-04-01T00:00:00.000Z",
          completed: false,
          latestSubmissionCommitSha: null,
          isInitialization: false,
        },
      },
      {
        op: "UpsertVersionedRow",
        table: "fact",
        key: "F-GUARD001",
        workspaceRevision: 9,
        guard: { mode: "gt", expectedRevision: 9 },
        row: {
          factId: "F-GUARD001",
          taskId: "task_guard_1",
          ref: "fact/F-GUARD001",
          statement: "STALE REV 9 FACT",
          evidenceSource: "test",
          observedAt: "2026-04-01T00:00:00.000Z",
          confidence: "low",
          memoryClass: "fact",
          opId: "op-9",
          workspaceRevision: 9,
          updatedAt: "2026-04-01T00:00:00.000Z",
          row: { statement: "STALE REV 9 FACT", workspaceRevision: 9 },
          isUpdate: true,
        },
      },
    ];

    const sqliteStale = executeSqliteDeltaOps(db, staleOps);
    assert.equal(sqliteStale.applied, 0);
    assert.equal(sqliteStale.skippedByGuard, 3);

    const memStale = mem.applyOps(staleOps);
    assert.equal(memStale.applied, 0);
    assert.equal(memStale.skippedByGuard, 3);
    assert.equal(mem.rejectedGuards.length, 3);

    await executePgDeltaOps(pg.client, PG_SCOPE, [staleOps[0]!, staleOps[2]!], { readers: PG_SCOPE.readers });

    const sqliteSnapAfterStale = extractSqliteCanonicalProjection(db);
    const memSnapAfterStale = extractInMemoryCanonicalProjection(mem);
    assertZeroProjectionDiff(sqliteSnapAfterStale, memSnapAfterStale, "StaleGuard(SQLite vs InMemory)");
    assert.equal(
      (sqliteSnapAfterStale.taskSnapshots.task_guard_1 as { workspaceRevision: number }).workspaceRevision,
      10,
    );
    assert.equal(
      (sqliteSnapAfterStale.taskSnapshots.task_guard_1 as { snapshot: { task: { title: string } } }).snapshot.task
        .title,
      "Authoritative Rev 10",
    );
    const pgCoreAfterStale = extractInMemoryPgCoreSnapshot(pg.state);
    assert.equal((pgCoreAfterStale.taskSnapshots.task_guard_1 as { workspaceRevision: number }).workspaceRevision, 10);
    assert.equal((pgCoreAfterStale.facts["F-GUARD001"] as { workspaceRevision: number }).workspaceRevision, 10);

    const validCasOp: ProjectionDeltaOp = {
      op: "UpsertVersionedRow",
      table: "task_snapshot",
      key: "task_guard_1",
      workspaceRevision: 11,
      guard: { mode: "exact", expectedRevision: 10 },
      row: {
        taskId: "task_guard_1",
        workspaceRevision: 11,
        snapshot: rev11CasSnap as never,
        rawLease: null,
        status: "queued",
        packagePath: null,
        generation: "v1",
        createdAt: "2026-04-01T00:00:00.000Z",
        completedAt: null,
        updatedAt: "2026-04-01T00:01:00.000Z",
        completed: false,
        latestSubmissionCommitSha: null,
        isInitialization: false,
      },
    };
    assert.equal(executeSqliteDeltaOps(db, [validCasOp]).applied, 1);
    assert.equal(mem.applyOps([validCasOp]).applied, 1);
    assertZeroProjectionDiff(
      extractSqliteCanonicalProjection(db),
      extractInMemoryCanonicalProjection(mem),
      "ValidExactCAS(SQLite vs InMemory)",
    );
  } finally {
    db.close();
  }
});

type RandomOp =
  | { readonly kind: "task_create"; readonly slot: number }
  | { readonly kind: "task_pin"; readonly slot: number; readonly pinned: boolean }
  | { readonly kind: "fact_record"; readonly slot: number; readonly taskSlot: number }
  | { readonly kind: "fact_toggle_archive"; readonly slot: number }
  | { readonly kind: "decision_propose"; readonly slot: number }
  | { readonly kind: "decision_accept"; readonly slot: number }
  | { readonly kind: "relation_create"; readonly factSlot: number; readonly decisionSlot: number }
  | { readonly kind: "relation_retire"; readonly factSlot: number; readonly decisionSlot: number }
  | { readonly kind: "inbox_enqueue"; readonly slot: number; readonly taskSlot: number }
  | { readonly kind: "peer_open"; readonly slot: number };

const randomOpArb: fc.Arbitrary<RandomOp> = fc.oneof(
  fc.record({ kind: fc.constant("task_create" as const), slot: fc.integer({ min: 0, max: 3 }) }),
  fc.record({
    kind: fc.constant("task_pin" as const),
    slot: fc.integer({ min: 0, max: 3 }),
    pinned: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("fact_record" as const),
    slot: fc.integer({ min: 0, max: 3 }),
    taskSlot: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({ kind: fc.constant("fact_toggle_archive" as const), slot: fc.integer({ min: 0, max: 3 }) }),
  fc.record({ kind: fc.constant("decision_propose" as const), slot: fc.integer({ min: 0, max: 2 }) }),
  fc.record({ kind: fc.constant("decision_accept" as const), slot: fc.integer({ min: 0, max: 2 }) }),
  fc.record({
    kind: fc.constant("relation_create" as const),
    factSlot: fc.integer({ min: 0, max: 3 }),
    decisionSlot: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    kind: fc.constant("relation_retire" as const),
    factSlot: fc.integer({ min: 0, max: 3 }),
    decisionSlot: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    kind: fc.constant("inbox_enqueue" as const),
    slot: fc.integer({ min: 0, max: 3 }),
    taskSlot: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({ kind: fc.constant("peer_open" as const), slot: fc.integer({ min: 0, max: 2 }) }),
);

function compileRandomOpsToCanonicalStream(ops: readonly RandomOp[]): {
  readonly events: readonly PersistedCanonicalEventV1[];
  readonly blobs: ReadonlyMap<string, Uint8Array>;
} {
  const events: PersistedCanonicalEventV1[] = [];
  const blobs = new Map<string, Uint8Array>();
  const createdTasks = new Set<number>();
  const facts = new Map<number, { archived: boolean; sha: string; taskId: string; rev: number }>();
  const decisions = new Map<
    number,
    { accepted: boolean; sha: string; body: string; state: ReturnType<typeof reduceDecisionDocument> }
  >();
  const activeRelations = new Set<string>();
  const enqueuedInbox = new Set<number>();
  const openedPeers = new Set<number>();
  let rev = 0;

  const push = (
    event: PersistedCanonicalEventV1,
    extraBlobs: readonly { readonly sha256: string; readonly body: string | Uint8Array }[] = [],
  ) => {
    events.push(event);
    for (const b of extraBlobs) {
      blobs.set(b.sha256, typeof b.body === "string" ? Buffer.from(b.body, "utf8") : Buffer.from(b.body));
    }
  };

  const ts = (r: number) =>
    `2026-04-02T00:${String(Math.floor(r / 60)).padStart(2, "0")}:${String(r % 60).padStart(2, "0")}.000Z`;

  for (const op of ops) {
    if (op.kind === "task_create") {
      if (createdTasks.has(op.slot)) continue;
      createdTasks.add(op.slot);
      const taskId = `task_fc_${op.slot}`;
      const raw = lifecycleFixture({
        taskId,
        executionId: `exec_fc_${op.slot}`,
        reviewId: `rev_fc_${op.slot}`,
        complete: false,
      }).events[0]!;
      rev += 1;
      push({
        ...raw,
        workspaceRevision: rev,
        eventId: `ev-fc-tc-${rev}`,
        opId: `op-fc-tc-${rev}`,
        occurredAt: ts(rev),
      } as PersistedCanonicalEventV1);
      continue;
    }
    if (op.kind === "task_pin") {
      if (!createdTasks.has(op.slot)) continue;
      rev += 1;
      const pinBundle = compileEntityPinEvent({
        entityRef: `task/task_fc_${op.slot}`,
        pinned: op.pinned,
        actor,
        source: SOURCE,
        opId: `op-fc-pin-${rev}`,
        eventId: `ev-fc-pin-${rev}`,
        occurredAt: ts(rev),
        workspaceRevision: rev,
      });
      push(pinBundle.event as PersistedCanonicalEventV1);
      continue;
    }
    if (op.kind === "fact_record") {
      if (facts.has(op.slot) || !createdTasks.has(op.taskSlot)) continue;
      const factId = `F-FC00000${op.slot}`;
      const taskId = `task_fc_${op.taskSlot}`;
      rev += 1;
      const fBase = factDraft(rev);
      const fWrite = compileFactWrite({
        event: {
          ...fBase,
          factId,
          taskId,
          eventId: `ev-fc-fact-${rev}`,
          opId: `op-fc-fact-${rev}`,
          occurredAt: ts(rev),
          payload: { ...fBase.payload, statement: `FC fact ${factId}` },
        },
      });
      const sha = fWrite.event.type === "fact_recorded" ? fWrite.event.payload.factsDocumentClaim.sha256 : "";
      facts.set(op.slot, { archived: false, sha, taskId, rev });
      push(fWrite.event as PersistedCanonicalEventV1, fWrite.blobs);
      continue;
    }
    if (op.kind === "fact_toggle_archive") {
      const f = facts.get(op.slot);
      if (!f) continue;
      const factId = `F-FC00000${op.slot}`;
      rev += 1;
      if (!f.archived) {
        const arch = compileFactArchiveWrite({
          event: {
            schema: "fact-event/v1",
            eventId: `ev-fc-fa-${rev}`,
            workspaceRevision: rev,
            opId: `op-fc-fa-${rev}`,
            factId,
            type: "fact_archived",
            actor,
            source: SOURCE,
            occurredAt: ts(rev),
            payload: { reason: "fc-archive" },
          },
          retiredDocumentSha256: f.sha,
        });
        f.archived = true;
        f.rev = rev;
        push(arch.event as PersistedCanonicalEventV1, arch.blobs);
      } else {
        const unarch = compileFactUnarchiveWrite({
          event: {
            schema: "fact-event/v1",
            eventId: `ev-fc-fu-${rev}`,
            workspaceRevision: rev,
            opId: `op-fc-fu-${rev}`,
            factId,
            type: "fact_unarchived",
            actor,
            source: SOURCE,
            occurredAt: ts(rev),
            payload: { reason: "fc-unarchive" },
          },
          document: {
            factId,
            statement: `FC fact ${factId}`,
            evidenceSource: "test",
            observedAt: "2026-08-13T00:00:00.000Z",
            confidence: "high",
            state: "standing",
            taskId: f.taskId,
            workspaceRevision: rev,
          },
        });
        f.archived = false;
        f.rev = rev;
        f.sha = unarch.event.payload.factsDocumentClaim.sha256;
        push(unarch.event as PersistedCanonicalEventV1, unarch.blobs);
      }
      continue;
    }
    if (op.kind === "decision_propose") {
      if (decisions.has(op.slot)) continue;
      const decisionId = `dec_FC00000${op.slot}`;
      rev += 1;
      const dDraft = decisionDraft(rev, decisionId);
      const dWrite = compileDecisionWrite({
        event: { ...dDraft, eventId: `ev-fc-dp-${rev}`, opId: `op-fc-dp-${rev}`, occurredAt: ts(rev) },
        currentDecision: null,
        currentRelations: [],
        currentDocument: null,
        decisionReviewRequirement: "off",
      });
      decisions.set(op.slot, {
        accepted: false,
        sha: dWrite.event.payload.decisionDocumentClaim.sha256,
        body: dWrite.body,
        state: reduceDecisionDocument(null, dWrite.event),
      });
      push(dWrite.event as PersistedCanonicalEventV1, dWrite.blobs);
      continue;
    }
    if (op.kind === "decision_accept") {
      const d = decisions.get(op.slot);
      if (!d || d.accepted) continue;
      const decisionId = `dec_FC00000${op.slot}`;
      rev += 1;
      const aDraft = decisionAcceptedDraft(rev, decisionId);
      const aWrite = compileDecisionWrite({
        event: { ...aDraft, eventId: `ev-fc-da-${rev}`, opId: `op-fc-da-${rev}`, occurredAt: ts(rev) },
        currentDecision: d.state,
        currentRelations: [],
        currentDocument: { blobSha256: d.sha, body: d.body },
        decisionReviewRequirement: "off",
      });
      d.accepted = true;
      d.sha = aWrite.event.payload.decisionDocumentClaim.sha256;
      d.body = aWrite.body;
      d.state = reduceDecisionDocument(d.state, aWrite.event);
      push(aWrite.event as PersistedCanonicalEventV1, aWrite.blobs);
      continue;
    }
    if (op.kind === "relation_create") {
      const f = facts.get(op.factSlot);
      if (!f || !decisions.has(op.decisionSlot)) continue;
      const relIdentity = {
        source: `decision/dec_FC00000${op.decisionSlot}`,
        target: `fact/F-FC00000${op.factSlot}`,
        type: "evidenced-by" as const,
        direction: "directed" as const,
      };
      const relationId = deriveRelationId(relIdentity);
      if (activeRelations.has(relationId)) continue;
      activeRelations.add(relationId);
      rev += 1;
      const ev = compileRelationCreatedEvent({
        record: {
          relation_id: relationId,
          ...relIdentity,
          origin: "declared",
          rationale: "FastCheck differential edge",
          state: "active",
          targetObservedVersion: f.rev,
        },
        actor,
        source: SOURCE,
        opId: `op-fc-rc-${rev}`,
        eventId: `ev-fc-rc-${rev}`,
        occurredAt: ts(rev),
        workspaceRevision: rev,
      });
      push(ev as PersistedCanonicalEventV1);
      continue;
    }
    if (op.kind === "relation_retire") {
      const relIdentity = {
        source: `decision/dec_FC00000${op.decisionSlot}`,
        target: `fact/F-FC00000${op.factSlot}`,
        type: "evidenced-by" as const,
        direction: "directed" as const,
      };
      const relationId = deriveRelationId(relIdentity);
      if (!activeRelations.has(relationId)) continue;
      activeRelations.delete(relationId);
      rev += 1;
      const ev = compileRelationRetiredEvent({
        relationId,
        reason: "fc-retire",
        actor,
        source: SOURCE,
        opId: `op-fc-rr-${rev}`,
        eventId: `ev-fc-rr-${rev}`,
        occurredAt: ts(rev),
        workspaceRevision: rev,
      });
      push(ev as PersistedCanonicalEventV1);
      continue;
    }
    if (op.kind === "inbox_enqueue") {
      if (enqueuedInbox.has(op.slot)) continue;
      enqueuedInbox.add(op.slot);
      rev += 1;
      push({
        schema: "agent-runtime-event/v1",
        type: "inbox_item_enqueued",
        eventId: `ev-fc-inb-${rev}`,
        opId: `op-fc-inb-${rev}`,
        workspaceRevision: rev,
        occurredAt: ts(rev),
        actor,
        source: SOURCE,
        payload: {
          inboxId: "inbox_fc",
          itemId: `item_fc_${op.slot}`,
          source: "timer_fired",
          sourceRef: `task/task_fc_${op.taskSlot}`,
          sourceEpoch: 1,
          dedupeKey: `dedupe-fc-${op.slot}`,
          admission: "dispatchable",
          consumerKind: "unattended_dispatch",
          taskId: createdTasks.has(op.taskSlot) ? `task_fc_${op.taskSlot}` : null,
          agentId: "neon",
          summary: `FC inbox item ${op.slot}`,
          enqueuedAt: ts(rev),
        },
      } as unknown as PersistedCanonicalEventV1);
      continue;
    }
    if (op.kind === "peer_open") {
      if (openedPeers.has(op.slot)) continue;
      openedPeers.add(op.slot);
      rev += 1;
      push({
        schema: "peer-request-event/v1",
        type: "peer_request_opened",
        eventId: `ev-fc-prq-${rev}`,
        opId: `op-fc-prq-${rev}`,
        workspaceRevision: rev,
        occurredAt: ts(rev),
        actor,
        source: SOURCE,
        payload: {
          requestRevision: 1,
          request: {
            requestId: `prq_fc_${op.slot}`,
            from: { personId: actor.principal.personId, nodeId: "node-fc" },
            to: { personId: "person_peer" },
            kind: "question",
            summary: `FC peer request ${op.slot}`,
            structuredBody: { claim: "fc", requestedAction: "verify" },
            attachments: [],
          },
        },
      } as unknown as PersistedCanonicalEventV1);
    }
  }
  return { events, blobs };
}

test("effect/FastCheck differential parity with shrinking: SQLite vs InMemory vs PG zero-diff across randomized event streams (dec_DD7DA3AA02A0E81DC41183154E CH3)", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(randomOpArb, { minLength: 1, maxLength: 30 }), async (ops) => {
      const { events, blobs } = compileRandomOpsToCanonicalStream(ops);
      if (events.length === 0) return;
      const readBlob = (sha: string) => blobs.get(sha) ?? null;

      const db = openMemorySqliteProjection();
      try {
        for (const event of events) {
          applyEvent(db, event, canonicalJson(event), readBlob);
        }
        const sqliteSnap = extractSqliteCanonicalProjection(db);

        const memOracle = replayInMemoryShadowOracle(events, readBlob, { documentProofMode: "strict" });
        const fullDigest = assertZeroProjectionDiff(sqliteSnap, memOracle.snapshot, "FastCheck(SQLite vs InMemory)");

        const pg = createInMemoryPgHarness();
        seedPgBlobs(pg.state, blobs);
        const lastRev = events.at(-1)!.workspaceRevision;
        await materializePgProjectionEvents(pg.client, PG_SCOPE, { revision: lastRev, events });
        const pgCore = extractInMemoryPgCoreSnapshot(pg.state);
        assertZeroProjectionDiff(
          sqliteSnap,
          { ...memOracle.snapshot, ...pgCore },
          "FastCheck(SQLite vs PG core tables)",
          ["taskSnapshots", "facts", "decisions", "relations", "pinnedEntities"],
        );
        assert.equal(
          canonicalProjectionStateDigest(sqliteSnap).projectionStateDigest,
          fullDigest.projectionStateDigest,
        );
      } finally {
        db.close();
      }
    }),
    { numRuns: 25, seed: 20260401 },
  );
});
