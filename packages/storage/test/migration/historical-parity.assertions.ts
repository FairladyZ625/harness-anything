import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import {
  compileDecisionWrite,
  reduceDecisionDocument,
  type DecisionDocumentState,
  type DecisionEventDraftV1,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import {
  serializePersistedCanonicalEvent,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { compileEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import { deriveRelationId } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import type { ArchivedExecutionV0 } from "@harness-anything/kernel/internal/domain/execution.ts";
import { compileFactWrite, type FactEventDraftV1 } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import {
  MIGRATION_DOCUMENT_POLICY_ID,
  MIGRATION_IMPORT_SOURCE,
  migrationImportWritePlan,
  type MigrationImportEventV1,
} from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import {
  compileRelationCreatedEvent,
  compileRelationDocumentWrite,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { createScheduleV1, type ScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import {
  compileScheduleDefinitionEvent,
  compileScheduleDeletedEvent,
} from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { openSqliteMigrationEndpoint } from "../../src/migration/sqlite-endpoint.ts";
import { createPgTaskProjectionSource } from "../../src/pg/pg-task-source.ts";
import { materializePgProjectionEvent } from "../../src/pg/pg-task-event-materialize.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { sqliteLedgerPath } from "../../src/store/sqlite-ledger-layout.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { initRepo } from "../store/task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const originalActor = { principal: { personId: "person-original" }, executor: null } as const;
const importerActor = { principal: { personId: "person-importer" }, executor: null } as const;

function makeDecisionDraft(input: {
  readonly decisionId: string;
  readonly revision: number;
  readonly occurredAt: string;
  readonly title: string;
  readonly claims?: readonly {
    readonly id: string;
    readonly text: string;
    readonly loadBearing: boolean;
  }[];
}): DecisionEventDraftV1 {
  return {
    schema: "decision-event/v1",
    eventId: `evt-prop-${input.decisionId}`,
    workspaceRevision: input.revision,
    opId: `op-prop-${input.decisionId}`,
    decisionId: input.decisionId,
    type: "decision_proposed",
    actor: originalActor,
    source: "local",
    occurredAt: input.occurredAt,
    payload: {
      title: input.title,
      question: `Question for ${input.decisionId}?`,
      riskTier: "medium",
      urgency: "medium",
      vertical: "software/coding",
      preset: "standard-task",
      decisionClass: "ordinary",
      appliesTo: { modules: ["storage"], productLines: [] },
      chosen: [{ id: "CH1", text: "Preserve exact historical parity." }],
      rejected: [{ id: "RJ1", text: "Drop legacy rows.", whyNot: "Breaks audit parity." }],
      body: [
        "## Context",
        "Historical parity fixture context.",
        "",
        "## Decision",
        "Preserve exact SQLite and PostgreSQL historical projection parity.",
        "",
        "## Consequences",
        "All 18 projection sections and 4 migration tables match byte-for-byte.",
      ].join("\n"),
      claims: input.claims ?? [{ id: "C1", text: "Parity holds.", loadBearing: false }],
      fulfillments: [],
      relations: [],
      provenance: [
        {
          runtime: "human",
          sessionId: "sess-parity",
          transcriptReachability: "by_session_id",
          boundAt: input.occurredAt,
        },
      ],
    },
  };
}

function makeArchivedExecution(input: {
  readonly executionId: string;
  readonly taskId: string;
  readonly iteration: number;
  readonly claimedAt: string;
}): ArchivedExecutionV0 {
  return {
    schema: "archived-execution/v1",
    generation: "v0",
    migratedFrom: `legacy-exec-${input.executionId}`,
    executionId: input.executionId,
    taskId: input.taskId,
    nodeId: "implementation",
    iteration: input.iteration,
    state: "accepted",
    actor: originalActor,
    claimedAt: input.claimedAt,
    submittedAt: input.claimedAt,
    closedAt: input.claimedAt,
    sessionBindings: [],
    outputs: [
      {
        migratedFrom: `legacy-out-${input.executionId}`,
        locator: `tasks/${input.taskId}-legacy/closeout.md`,
        substrate: "repository-path",
        checkerReceiptRef: `receipt-${input.executionId}`,
        checkerResult: "pass",
      },
    ],
    submission: null,
    archivedSubmission: {
      completionClaim: `Archived execution ${input.executionId}`,
      deliverables: [`tasks/${input.taskId}-legacy/closeout.md`],
      verificationNotes: ["historical replay"],
      knownGaps: [],
      residualRisks: [],
      evidenceRefs: [],
    },
  };
}

function makeSchedule(scheduleId: string, name: string, createdAt: string): ScheduleV1 {
  return createScheduleV1({
    scheduleId,
    name,
    mode: "detect",
    spec: {
      trigger: { kind: "interval", everyMs: 1_800_000, anchorAt: createdAt },
      target: { kind: "agent", agentId: "codex" },
      mission: `Mission for ${scheduleId}`,
    },
    actor: originalActor,
    occurredAt: createdAt,
  });
}

export async function assertHistoricalMigrationParity(adminPool: Pool): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "ha-pg-hist-parity-")),
    sourceRoot = path.join(root, "source"),
    repoId = "historical-parity",
    scope = { tenantId: "hist-tenant", projectId: "hist-project", readers: [], policyEpoch: 0 };
  let source: ReturnType<typeof openSqliteMigrationEndpoint> | undefined;

  try {
    mkdirSync(sourceRoot, { recursive: true });
    initRepo(sourceRoot);

    const writer = makeTaskEventStore({ repoId, rootDir: sourceRoot });
    let revision = 0;
    const stamp = (tag: string, minute: number) => ({
      eventId: `evt-${tag}`,
      opId: `op-${tag}`,
      workspaceRevision: ++revision,
      occurredAt: `2026-07-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
    });

    // === Bug #1: Historical migration-import task (pinned) + two migration-import executions ===
    const migratedTaskId = "task_legacy_exec_owner",
      migratedTaskDocBody = "# Legacy Task\n",
      migratedTaskDocSha = sha256Text(migratedTaskDocBody),
      migratedTaskStamp = stamp("mig-task", 1),
      migratedTaskEvent: MigrationImportEventV1 = {
        schema: "migration-import-event/v1",
        ...migratedTaskStamp,
        type: "entity_migrated",
        actor: originalActor,
        source: MIGRATION_IMPORT_SOURCE,
        payload: {
          migratedFrom: "legacy-task-1",
          generation: "v0",
          entity: {
            kind: "task",
            provenance: "imported_snapshot",
            task: {
              schema: "task/v2",
              contractVersion: 1,
              taskId: migratedTaskId,
              title: "Legacy migrated task with executions",
              taskClass: "standard",
              status: "active",
              currentNode: "implementation",
              iteration: 2,
              graph: REPLAY_TASK_GRAPH,
              completionGateIds: [],
              presetSnapshotDigest: `sha256:${"a".repeat(64)}`,
              createdBy: originalActor,
              packageDisposition: "active",
              pinned: true,
              supersededBy: null,
            },
            originalStatus: "active",
            packagePath: `tasks/${migratedTaskId}-legacy`,
            documentClaim: {
              path: `tasks/${migratedTaskId}-legacy/INDEX.md`,
              sha256: migratedTaskDocSha,
              size: Buffer.byteLength(migratedTaskDocBody),
              mediaType: "text/markdown",
              policyId: MIGRATION_DOCUMENT_POLICY_ID,
            },
          },
        },
      };
    writer.append({
      event: migratedTaskEvent,
      plan: migrationImportWritePlan(migratedTaskEvent),
      blobs: [
        {
          sha256: migratedTaskDocSha,
          size: Buffer.byteLength(migratedTaskDocBody),
          mediaType: "text/markdown",
          body: migratedTaskDocBody,
        },
      ],
    });

    const exec1Id = "exec_legacy_0001",
      exec2Id = "exec_legacy_0002",
      execImports = [
        { executionId: exec1Id, iteration: 1, minute: 2 },
        { executionId: exec2Id, iteration: 2, minute: 3 },
      ];
    let exec1Revision = 0;
    for (const item of execImports) {
      const execStamp = stamp(`mig-${item.executionId}`, item.minute),
        execution = makeArchivedExecution({
          executionId: item.executionId,
          taskId: migratedTaskId,
          iteration: item.iteration,
          claimedAt: execStamp.occurredAt,
        }),
        execDocBody = JSON.stringify(execution),
        execDocSha = sha256Text(execDocBody),
        execEvent: MigrationImportEventV1 = {
          schema: "migration-import-event/v1",
          ...execStamp,
          type: "entity_migrated",
          // Distinct actor & occurredAt verify Bug #1 pin preservation (INSERT OR IGNORE).
          actor: importerActor,
          source: MIGRATION_IMPORT_SOURCE,
          payload: {
            migratedFrom: `legacy-${item.executionId}`,
            generation: "v0",
            entity: {
              kind: "execution",
              execution,
              documentClaim: {
                path: `tasks/${migratedTaskId}-legacy/executions/${item.executionId}.md`,
                sha256: execDocSha,
                size: Buffer.byteLength(execDocBody),
                mediaType: "application/json",
                policyId: MIGRATION_DOCUMENT_POLICY_ID,
              },
            },
          },
        };
      if (item.executionId === exec1Id) exec1Revision = execStamp.workspaceRevision;
      writer.append({
        event: execEvent,
        plan: migrationImportWritePlan(execEvent),
        blobs: [
          {
            sha256: execDocSha,
            size: Buffer.byteLength(execDocBody),
            mediaType: "application/json",
            body: execDocBody,
          },
        ],
      });
    }

    // === Bug #2 & #6: Decisions for pin retirement + code-point coverageRows ordering ===
    const decisionStates = new Map<
        string,
        { state: DecisionDocumentState; docSha: string; docBody: string; revision: number }
      >(),
      proposeAndPin = (
        decisionId: string,
        minute: number,
        pin: boolean,
        claims?: readonly { readonly id: string; readonly text: string; readonly loadBearing: boolean }[],
      ) => {
        const s = stamp(`prop-${decisionId}`, minute),
          compiled = compileDecisionWrite({
            decisionReviewRequirement: "off",
            currentDecision: null,
            currentRelations: [],
            currentDocument: null,
            event: makeDecisionDraft({
              decisionId,
              revision: s.workspaceRevision,
              occurredAt: s.occurredAt,
              title: `Decision ${decisionId}`,
              claims,
            }),
          });
        writer.append({ event: compiled.event, plan: compiled.plan, blobs: compiled.blobs });
        decisionStates.set(decisionId, {
          state: reduceDecisionDocument(null, compiled.event),
          docSha: compiled.event.payload.decisionDocumentClaim.sha256,
          docBody: compiled.body,
          revision: s.workspaceRevision,
        });
        if (pin) {
          const pinStamp = stamp(`pin-${decisionId}`, minute);
          writer.append(
            compileEntityPinEvent({
              entityRef: `decision/${decisionId}`,
              pinned: true,
              ...pinStamp,
              actor: originalActor,
              source: "local",
            }),
          );
        }
      };

    // Unsorted claims & mixed-case decision IDs exercise Bug #6 (claim.id code-point sort + COLLATE "C").
    proposeAndPin("dec_cov_lower", 4, false, [
      { id: "CH2", text: "Claim CH2", loadBearing: true },
      { id: "C10", text: "Claim C10", loadBearing: true },
      { id: "C2", text: "Claim C2", loadBearing: true },
      { id: "C4", text: "Claim C4", loadBearing: true },
      { id: "C1", text: "Claim C1", loadBearing: true },
    ]);
    proposeAndPin("dec_COV_UPPER", 5, false, [
      { id: "C10", text: "Upper C10", loadBearing: true },
      { id: "C2", text: "Upper C2", loadBearing: true },
      { id: "CH2", text: "Upper CH2", loadBearing: true },
    ]);
    proposeAndPin("dec_PIN_ACC", 6, true);
    proposeAndPin("dec_PIN_REJ", 7, true);
    proposeAndPin("dec_PIN_SUP", 8, true);
    proposeAndPin("dec_PIN_RET", 9, true);
    proposeAndPin("dec_PIN_KEEP", 10, true);

    const transitionDecision = (
      decisionId: string,
      type: "decision_accepted" | "decision_rejected" | "decision_superseded" | "decision_retired",
      minute: number,
    ) => {
      const prev = decisionStates.get(decisionId)!,
        s = stamp(`${type}-${decisionId}`, minute),
        baseDraft = {
          schema: "decision-event/v1" as const,
          ...s,
          decisionId,
          actor: originalActor,
          source: "local" as const,
        },
        eventDraft: DecisionEventDraftV1 =
          type === "decision_accepted"
            ? {
                ...baseDraft,
                type,
                payload: {
                  rationale: "Accepted in parity test",
                  judgmentOnlyRationale: "Accepted in parity test without external evidence.",
                },
              }
            : type === "decision_rejected"
              ? {
                  ...baseDraft,
                  type,
                  payload: {
                    reason: "Rejected in parity test",
                  },
                }
              : type === "decision_superseded"
                ? {
                    ...baseDraft,
                    type,
                    payload: {
                      reason: "Superseded in parity test",
                    },
                  }
                : {
                    ...baseDraft,
                    type,
                    payload: {
                      reason: "Retired in parity test",
                    },
                  };
      const compiled = compileDecisionWrite({
        decisionReviewRequirement: "off",
        currentDecision: prev.state,
        currentRelations: [],
        currentDocument: {
          blobSha256: prev.docSha,
          body: prev.docBody,
        },
        approval: { approvedBy: originalActor.principal.personId, at: s.occurredAt, channel: "cli" },
        event: eventDraft,
      });
      writer.append({ event: compiled.event, plan: compiled.plan, blobs: compiled.blobs });
      decisionStates.set(decisionId, {
        state: reduceDecisionDocument(prev.state, compiled.event),
        docSha: compiled.event.payload.decisionDocumentClaim.sha256,
        docBody: compiled.body,
        revision: s.workspaceRevision,
      });
    };

    const pinDecision = (decisionId: string, minute: number, tag: string) => {
      writer.append(
        compileEntityPinEvent({
          entityRef: `decision/${decisionId}`,
          pinned: true,
          ...stamp(`pin-${tag}-${decisionId}`, minute),
          actor: originalActor,
          source: "local",
        }),
      );
    };

    transitionDecision("dec_PIN_ACC", "decision_accepted", 11);
    transitionDecision("dec_PIN_REJ", "decision_rejected", 12);
    // Accept -> re-pin -> supersede/retire so both transitions exercise automatic pin retirement from in_effect.
    transitionDecision("dec_PIN_SUP", "decision_accepted", 12);
    pinDecision("dec_PIN_SUP", 13, "re");
    transitionDecision("dec_PIN_SUP", "decision_superseded", 13);
    transitionDecision("dec_PIN_RET", "decision_accepted", 13);
    pinDecision("dec_PIN_RET", 14, "re");
    transitionDecision("dec_PIN_RET", "decision_retired", 14);

    // === Bug #2 & #3: Schedules (keep one, pin & delete another) ===
    const schedKeep = makeSchedule("sched-keep", "Keep schedule", "2026-07-01T00:15:00.000Z"),
      schedKeepStamp = stamp("sched-keep-create", 15),
      schedKeepCreated = compileScheduleDefinitionEvent({
        ...schedKeepStamp,
        type: "schedule_created",
        schedule: schedKeep,
        actor: originalActor,
        source: "local",
      });
    writer.append(schedKeepCreated);
    const schedKeepRevision = schedKeepStamp.workspaceRevision;

    const schedDel = makeSchedule("sched-del", "Deleted schedule", "2026-07-01T00:16:00.000Z"),
      schedDelCreateStamp = stamp("sched-del-create", 16),
      schedDelCreated = compileScheduleDefinitionEvent({
        ...schedDelCreateStamp,
        type: "schedule_created",
        schedule: schedDel,
        actor: originalActor,
        source: "local",
      });
    writer.append(schedDelCreated);
    writer.append(
      compileEntityPinEvent({
        entityRef: "schedule/sched-del",
        pinned: true,
        ...stamp("pin-sched-del", 17),
        actor: originalActor,
        source: "local",
      }),
    );
    writer.append(
      compileScheduleDeletedEvent({
        ...stamp("sched-del-delete", 18),
        type: "schedule_deleted",
        schedule: schedDel,
        baseBlobSha256: schedDelCreated.blobs[0]!.sha256,
        reason: "Removed schedule",
        actor: originalActor,
        source: "local",
      }),
    );

    // === Bug #4: Pre-f95bd6b8c superseded facts (one unheld -> document-history, one held -> active document) ===
    const factUnheldId = "F-H1ST0001",
      factHeldId = "F-H1ST0002",
      makeFactDraft = (
        factId: string,
        minute: number,
        statement: string,
        supersedes?: { readonly factRef: `fact/${string}`; readonly rationale: string },
      ): FactEventDraftV1 => ({
        schema: "fact-event/v1",
        ...stamp(`fact-${factId}`, minute),
        factId,
        type: "fact_recorded",
        actor: originalActor,
        source: "local",
        payload: {
          statement,
          evidenceSource: "parity-fixture",
          observedAt: `2026-07-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
          confidence: "high",
          memoryClass: "semantic",
          memoryTags: ["pattern"],
          provenance: [
            {
              runtime: "human",
              sessionId: "sess-parity",
              transcriptReachability: "by_session_id",
              boundAt: `2026-07-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
            },
          ],
          ...(supersedes === undefined ? {} : { supersedes }),
        },
      });

    const factUnheldWrite = compileFactWrite({
        event: makeFactDraft(factUnheldId, 19, "Unheld original fact"),
      }),
      factHeldWrite = compileFactWrite({
        event: makeFactDraft(factHeldId, 20, "Held original fact"),
      });
    writer.append(factUnheldWrite);
    writer.append(factHeldWrite);

    // Hold factHeldId via an active decision->fact evidenced-by relation.
    const holdRelIdentity = {
        source: "decision/dec_PIN_KEEP/C1",
        target: `fact/${factHeldId}`,
        type: "evidenced-by" as const,
        direction: "directed" as const,
      },
      holdRelEvent = compileRelationCreatedEvent({
        record: {
          relation_id: deriveRelationId(holdRelIdentity),
          ...holdRelIdentity,
          origin: "declared",
          state: "active",
          rationale: "Hold superseded fact in active materialization",
          targetObservedVersion: null,
        },
        ...stamp("rel-hold-fact", 21),
        actor: originalActor,
        source: "local",
      });
    writer.append(compileRelationDocumentWrite(holdRelEvent, []));

    const supersedeUnheld = compileFactWrite({
        event: makeFactDraft("F-H1ST0003", 22, "Replacement for unheld fact", {
          factRef: `fact/${factUnheldId}`,
          rationale: "Updated observation",
        }),
        supersededFact: {
          factId: factUnheldId,
          baseDocumentSha256: factUnheldWrite.event.payload.factsDocumentClaim!.sha256,
          statement: "Unheld original fact",
          evidenceSource: "parity-fixture",
          observedAt: "2026-07-01T00:19:00.000Z",
          confidence: "high",
        },
      }),
      supersedeHeld = compileFactWrite({
        event: makeFactDraft("F-H1ST0004", 23, "Replacement for held fact", {
          factRef: `fact/${factHeldId}`,
          rationale: "Updated held observation",
        }),
        supersededFact: {
          factId: factHeldId,
          baseDocumentSha256: factHeldWrite.event.payload.factsDocumentClaim!.sha256,
          statement: "Held original fact",
          evidenceSource: "parity-fixture",
          observedAt: "2026-07-01T00:20:00.000Z",
          confidence: "high",
        },
      });
    writer.append(supersedeUnheld);
    writer.append(supersedeHeld);

    // === Bug #5: Relation target version witness (anchored ref, relation/*, execution/*, schedule/*, migration-import) ===
    const anchoredRelIdentity = {
        source: "decision/dec_PIN_KEEP/C1",
        target: "decision/dec_COV_UPPER/C10",
        type: "supports" as const,
        direction: "directed" as const,
      },
      anchoredRelId = deriveRelationId(anchoredRelIdentity),
      anchoredRelEvent = compileRelationCreatedEvent({
        record: {
          relation_id: anchoredRelId,
          ...anchoredRelIdentity,
          origin: "declared",
          state: "active",
          rationale: "Target anchored decision claim",
          targetObservedVersion: null,
        },
        ...stamp("rel-anchored", 24),
        actor: originalActor,
        source: "local",
      });
    writer.append(compileRelationDocumentWrite(anchoredRelEvent, []));
    const anchoredRelRevision = anchoredRelEvent.workspaceRevision;

    const relationTargetIdentity = {
        source: `task/${migratedTaskId}`,
        target: `relation/${anchoredRelId}`,
        type: "relates" as const,
        direction: "directed" as const,
      },
      relationTargetId = deriveRelationId(relationTargetIdentity),
      relationTargetEvent = compileRelationCreatedEvent({
        record: {
          relation_id: relationTargetId,
          ...relationTargetIdentity,
          origin: "declared",
          state: "active",
          rationale: "Target another relation",
          targetObservedVersion: null,
        },
        ...stamp("rel-to-rel", 25),
        actor: originalActor,
        source: "local",
      });
    writer.append(compileRelationDocumentWrite(relationTargetEvent, []));

    const execTargetIdentity = {
        source: `relation/${anchoredRelId}`,
        target: `execution/${exec1Id}`,
        type: "relates" as const,
        direction: "directed" as const,
      },
      execTargetId = deriveRelationId(execTargetIdentity),
      execTargetEvent = compileRelationCreatedEvent({
        record: {
          relation_id: execTargetId,
          ...execTargetIdentity,
          origin: "declared",
          state: "active",
          rationale: "Target migrated execution",
          targetObservedVersion: null,
        },
        ...stamp("rel-to-exec", 26),
        actor: originalActor,
        source: "local",
      });
    writer.append(compileRelationDocumentWrite(execTargetEvent, []));

    const schedTargetIdentity = {
        source: `relation/${anchoredRelId}`,
        target: "schedule/sched-keep",
        type: "relates" as const,
        direction: "directed" as const,
      },
      schedTargetId = deriveRelationId(schedTargetIdentity),
      schedTargetEvent = compileRelationCreatedEvent({
        record: {
          relation_id: schedTargetId,
          ...schedTargetIdentity,
          origin: "declared",
          state: "active",
          rationale: "Target live schedule entity",
          targetObservedVersion: null,
        },
        ...stamp("rel-to-sched", 27),
        actor: originalActor,
        source: "local",
      });
    writer.append(compileRelationDocumentWrite(schedTargetEvent, []));

    const migTaskRelIdentity = {
        source: "decision/dec_PIN_ACC/CH1",
        target: `task/${migratedTaskId}`,
        type: "derives" as const,
        direction: "directed" as const,
      },
      migTaskRelId = deriveRelationId(migTaskRelIdentity),
      migTaskRelEvent: MigrationImportEventV1 = {
        schema: "migration-import-event/v1",
        ...stamp("mig-rel-task", 28),
        type: "entity_migrated",
        actor: importerActor,
        source: MIGRATION_IMPORT_SOURCE,
        payload: {
          migratedFrom: "legacy-rel-task",
          generation: "v0",
          entity: {
            kind: "relation",
            ownerRef: "decision/dec_PIN_ACC",
            relation: {
              relation_id: migTaskRelId,
              ...migTaskRelIdentity,
              strength: "strong",
              origin: "declared",
              state: "active",
              rationale: "Historical imported relation targeting migrated task",
            },
          },
        },
      };
    writer.append({ event: migTaskRelEvent, plan: migrationImportWritePlan(migTaskRelEvent), blobs: [] });

    const migPersonRelIdentity = {
        source: `task/${migratedTaskId}`,
        target: "person/alice",
        type: "assigned-to" as const,
        direction: "directed" as const,
      },
      migPersonRelId = deriveRelationId(migPersonRelIdentity),
      migPersonRelEvent: MigrationImportEventV1 = {
        schema: "migration-import-event/v1",
        ...stamp("mig-rel-person", 29),
        type: "entity_migrated",
        actor: importerActor,
        source: MIGRATION_IMPORT_SOURCE,
        payload: {
          migratedFrom: "legacy-rel-person",
          generation: "v0",
          entity: {
            kind: "relation",
            ownerRef: `task/${migratedTaskId}`,
            relation: {
              relation_id: migPersonRelId,
              ...migPersonRelIdentity,
              strength: "strong",
              origin: "declared",
              state: "active",
              rationale: "Historical imported relation targeting person ref",
            },
          },
        },
      };
    writer.append({ event: migPersonRelEvent, plan: migrationImportWritePlan(migPersonRelEvent), blobs: [] });

    await writer.drain();

    // Rewrite the two superseding fact events in SQLite to reproduce pre-f95bd6b8c historical events
    // (supersededFactsDocumentClaim present, supersededFactsDocumentRetirement absent) and matching
    // historical document_head entries (also exercising Bug #7 direct ha_document_heads export).
    const sqliteDb = new DatabaseSync(sqliteLedgerPath(sourceRoot));
    try {
      for (const write of [supersedeUnheld, supersedeHeld]) {
        const { supersededFactsDocumentRetirement: _omitted, ...legacyPayload } = write.event.payload;
        assert.ok(_omitted);
        const legacyEvent = { ...write.event, payload: legacyPayload } as PersistedCanonicalEventV1,
          eventJson = serializePersistedCanonicalEvent(legacyEvent),
          eventDigest = `sha256:${sha256Text(eventJson)}`,
          claim = write.event.payload.supersededFactsDocumentClaim!;
        sqliteDb
          .prepare("UPDATE event SET event_json = ?, digest = ? WHERE revision = ?")
          .run(eventJson, eventDigest, write.event.workspaceRevision);
        sqliteDb
          .prepare(
            "INSERT INTO document_head(path, sha256, size, node_kind, revision) VALUES (?, ?, ?, 'file', ?) " +
              "ON CONFLICT(path) DO UPDATE SET sha256=excluded.sha256, size=excluded.size, node_kind=excluded.node_kind, revision=excluded.revision",
          )
          .run(claim.path, claim.sha256, claim.size, write.event.workspaceRevision);
      }
    } finally {
      sqliteDb.close();
    }

    // === Bug #7: Add 2 historical unreferenced CAS blobs in SQLite ===
    const objectRoot = path.join(path.dirname(sqliteLedgerPath(sourceRoot)), "objects", "sha256"),
      orphanBlobs = ["historical unreferenced blob alpha\n", "historical unreferenced blob beta\n"].map((body) => ({
        body,
        sha256: sha256Text(body),
      }));
    for (const orphan of orphanBlobs) {
      const dir = path.join(objectRoot, orphan.sha256.slice(0, 2));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, orphan.sha256.slice(2)), orphan.body, "utf8");
    }

    // Run full SQLite -> PostgreSQL migration (includes readMigrationProjection + auditMigrationProjection
    // + auditPgProjectionRows + 4-table digest verification).
    source = openSqliteMigrationEndpoint({ rootDir: sourceRoot, repoId, scope });
    const pg = await openPgMigrationEndpoint({ pool: adminPool, repoId, scope }),
      before = await source.export("historical-parity"),
      forwardDir = path.join(root, "forward"),
      forwardReceipt = await migrateStorage({
        repoId,
        runId: "historical-parity",
        source,
        target: pg,
        exportDirectory: forwardDir,
      });
    assert.equal(forwardReceipt.phase, "target_activated");
    const pgExportDir = path.join(root, "pg-export"),
      afterPgWithFiles = await pg.export("historical-parity", { exportDirectory: pgExportDir }),
      afterPg = afterPgWithFiles.map(({ files: _omitted, ...tuple }) => tuple);
    assert.deepEqual(afterPg, before);

    // Bug #7: verify PG complete-head export streamed both historical document_heads and unreferenced blobs verbatim.
    const exportedDocHeads = readFileSync(path.join(pgExportDir, afterPgWithFiles[0]!.files!.documentHeads), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { path: string; sha256: string | null; revision: number }),
      docHeadByPath = new Map(exportedDocHeads.map((row) => [row.path, row]));
    assert.equal(
      docHeadByPath.get(`facts/${factUnheldId}.md`)?.sha256,
      supersedeUnheld.event.payload.supersededFactsDocumentClaim!.sha256,
    );
    assert.equal(docHeadByPath.get(`facts/${factUnheldId}.md`)?.revision, supersedeUnheld.event.workspaceRevision);
    assert.equal(
      docHeadByPath.get(`facts/${factHeldId}.md`)?.sha256,
      supersedeHeld.event.payload.supersededFactsDocumentClaim!.sha256,
    );
    assert.equal(docHeadByPath.get(`facts/${factHeldId}.md`)?.revision, supersedeHeld.event.workspaceRevision);
    const exportedBlobShas = new Set(
      readFileSync(path.join(pgExportDir, afterPgWithFiles[0]!.files!.blobs), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { sha256: string }).sha256),
    );
    for (const orphan of orphanBlobs) assert.equal(exportedBlobShas.has(orphan.sha256), true);

    // Direct PostgreSQL query assertions covering each of the 7 fixes explicitly.
    const pgProjection = createPgTaskProjectionSource({ pool: adminPool, scope, repoId });
    try {
      // Bug #1: migrated executions in task snapshot + entity:execution + preserved original task pin
      const snap = await pgProjection.readSnapshot(migratedTaskId);
      assert.ok(snap);
      assert.deepEqual(
        snap.executions.map((e) => e.executionId),
        [exec1Id, exec2Id],
      );
      const execEntities = await pgProjection.listEntities("execution");
      assert.deepEqual(
        execEntities.map((row) => ({ id: row.id, ownerId: row.ownerId })),
        [
          { id: exec1Id, ownerId: migratedTaskId },
          { id: exec2Id, ownerId: migratedTaskId },
        ],
      );

      // Bug #2: terminal decisions & deleted schedule unpinned; task pin kept original pinnedAt/pinnedBy
      const pins = await pgProjection.listPinnedEntities();
      assert.deepEqual(pins.map((row) => row.entityRef).sort(), ["decision/dec_PIN_KEEP", `task/${migratedTaskId}`]);
      const taskPin = pins.find((row) => row.entityRef === `task/${migratedTaskId}`)!;
      assert.equal(taskPin.pinnedAt, migratedTaskStamp.occurredAt);
      assert.equal(taskPin.pinnedBy, originalActor.principal.personId);

      // Bug #3: deleted schedule removed from entity:schedule
      const schedules = await pgProjection.listEntities("schedule");
      assert.deepEqual(
        schedules.map((row) => row.id),
        ["sched-keep"],
      );
      assert.equal(await pgProjection.getEntity("schedule", "sched-del"), null);

      // Bug #4: pre-f95bd6b8c superseded facts updated in document-history (unheld) and document (held)
      assert.equal((await pgProjection.readDocument(`facts/${factUnheldId}.md`)).document, null);
      const unheldHist = (await pgProjection.readDocumentHistory(`facts/${factUnheldId}.md`)).document;
      assert.equal(unheldHist?.blobSha256, supersedeUnheld.event.payload.supersededFactsDocumentClaim!.sha256);
      assert.match(unheldHist?.body ?? "", /State: superseded_fact/u);

      const heldActive = (await pgProjection.readDocument(`facts/${factHeldId}.md`)).document;
      assert.equal(heldActive?.blobSha256, supersedeHeld.event.payload.supersededFactsDocumentClaim!.sha256);
      assert.match(heldActive?.body ?? "", /State: superseded_fact/u);
      assert.equal((await pgProjection.readDocumentHistory(`facts/${factHeldId}.md`)).document, null);

      // Bug #5: anchored ref, relation/*, execution/*, schedule/*, and migrated relation target witnesses
      const allRelations = (await pgProjection.readRelationQuery({})).rows,
        byId = new Map(allRelations.map((r) => [r.relationId, r]));
      assert.equal(byId.get(anchoredRelId)?.targetObservedVersion, decisionStates.get("dec_COV_UPPER")!.revision);
      assert.equal(byId.get(anchoredRelId)?.freshness, "current");
      assert.equal(byId.get(relationTargetId)?.targetObservedVersion, anchoredRelRevision);
      assert.equal(byId.get(relationTargetId)?.freshness, "current");
      assert.equal(byId.get(execTargetId)?.targetObservedVersion, exec1Revision);
      assert.equal(byId.get(execTargetId)?.freshness, "current");
      assert.equal(byId.get(schedTargetId)?.targetObservedVersion, schedKeepRevision);
      assert.equal(byId.get(schedTargetId)?.freshness, "current");
      assert.equal(byId.get(migTaskRelId)?.targetObservedVersion, snap.revision);
      assert.equal(byId.get(migTaskRelId)?.freshness, "current");
      assert.equal(byId.get(migPersonRelId)?.targetObservedVersion, null);

      // Bug #6: readDecisionGraph.coverageRows sorted by decision_id COLLATE "C" and claim.id code-point order
      const graph = await pgProjection.readDecisionGraph(),
        covRefs = graph.coverageRows
          .filter((row) => row.decisionRef === "decision/dec_COV_UPPER" || row.decisionRef === "decision/dec_cov_lower")
          .map((row) => row.claimRef);
      assert.deepEqual(covRefs, [
        "decision/dec_COV_UPPER/C10",
        "decision/dec_COV_UPPER/C2",
        "decision/dec_COV_UPPER/CH2",
        "decision/dec_cov_lower/C1",
        "decision/dec_cov_lower/C10",
        "decision/dec_cov_lower/C2",
        "decision/dec_cov_lower/C4",
        "decision/dec_cov_lower/CH2",
      ]);

      // Bug #7: unreferenced historical blobs were imported into PG and re-exported identically
      const pgBlobRows = await adminPool.query<{ sha256: string }>(
        "SELECT sha256 FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2",
        [scope.tenantId, scope.projectId],
      );
      const pgBlobSet = new Set(pgBlobRows.rows.map((r) => r.sha256));
      for (const orphan of orphanBlobs) assert.equal(pgBlobSet.has(orphan.sha256), true);
    } finally {
      await pgProjection.close();
    }

    // Bug #1 negative check: duplicate migrated executionId on the same task fails closed.
    await assert.rejects(
      withPostgresTransaction(
        adminPool,
        async (client) => {
          const dupExecution = makeArchivedExecution({
              executionId: exec1Id,
              taskId: migratedTaskId,
              iteration: 9,
              claimedAt: "2026-07-01T00:59:00.000Z",
            }),
            dupDocBody = JSON.stringify(dupExecution),
            dupDocSha = sha256Text(dupDocBody),
            dupEvent: MigrationImportEventV1 = {
              schema: "migration-import-event/v1",
              eventId: "evt-dup-exec",
              opId: "op-dup-exec",
              workspaceRevision: revision + 1,
              occurredAt: "2026-07-01T00:59:00.000Z",
              type: "entity_migrated",
              actor: importerActor,
              source: MIGRATION_IMPORT_SOURCE,
              payload: {
                migratedFrom: "legacy-dup-exec",
                generation: "v0",
                entity: {
                  kind: "execution",
                  execution: dupExecution,
                  documentClaim: {
                    path: `tasks/${migratedTaskId}-legacy/executions/${exec1Id}.md`,
                    sha256: dupDocSha,
                    size: Buffer.byteLength(dupDocBody),
                    mediaType: "application/json",
                    policyId: MIGRATION_DOCUMENT_POLICY_ID,
                  },
                },
              },
            };
          await materializePgProjectionEvent(client, scope, {
            event: dupEvent,
            readContentBlob: () => Buffer.from(dupDocBody, "utf8"),
          });
        },
        scope,
      ),
      /migration execution owner or identity mismatch/,
    );

    // Bug #7 negative check: deleting an event-claimed blob from PG fails export with storage_migration_mismatch.
    const claimedSha = migratedTaskDocSha,
      savedBlob = (
        await adminPool.query<{
          sha256: string;
          size: string;
          body: Buffer;
          readers: string[];
          policy_epoch: string;
        }>(
          "SELECT sha256, size, body, readers, policy_epoch FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [scope.tenantId, scope.projectId, claimedSha],
        )
      ).rows[0]!;
    await adminPool.query("DELETE FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3", [
      scope.tenantId,
      scope.projectId,
      claimedSha,
    ]);
    try {
      await assert.rejects(pg.export("missing-claimed-blob"), { code: "storage_migration_mismatch" });
    } finally {
      await adminPool.query(
        "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          scope.tenantId,
          scope.projectId,
          savedBlob.sha256,
          savedBlob.size,
          savedBlob.body,
          savedBlob.readers,
          savedBlob.policy_epoch,
        ],
      );
    }

    // Re-verify PG export matches SQLite source verbatim after restoring the blob.
    assert.deepEqual(await pg.export("historical-parity-restored"), before);
  } finally {
    await source?.close();
    removeTempRepository(root);
  }
}
