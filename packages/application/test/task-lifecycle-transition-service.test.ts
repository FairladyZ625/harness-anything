// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { completionSnapshot, emptyCompletionContract } from "../../kernel/test/domain/completion.fixtures.ts";
import {
  applyTransition,
  canonicalGateReceipts,
  completionBlockers,
  normalizeTaskLifecycleCommand,
  reviewDigest,
  serializePersistedCanonicalEvent,
  sha256Text,
  submissionDigest,
  type TaskEventV1,
  getEntityKindContract,
  projectBaseEntityAtCut,
  requireEntityTypeContract,
  type ActorIdentity,
  type BaseEntity,
  type CompletionReadinessContext,
  type EntityActionExplanationSetV1,
  type TaskLifecycleSnapshot,
  compileEntityPinEvent,
  taskLifecycleWritePlan,
  type WriteSource,
} from "@harness-anything/kernel";
import {
  openSqliteEventStore,
  activateEmptyCanonicalGeneration,
  makeTaskEventReader,
  makeTaskEventStore as __s2_makeTaskEventStore,
  makeTaskProjection as __s2_makeTaskProjection,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  makeTaskEventStore,
  makeTaskProjection,
  serializeTaskEvent,
  TASK_LEASE_BROKER_CONTRACT,
} from "../../storage/test/store/task-lifecycle-runtime.ts";
import { makeTaskLifecycleService, TaskLifecycleOperationConflict } from "../src/task-lifecycle-service.ts";
import { lifecycleHarness, replayGraph, owner, reviewer } from "./task-lifecycle-test-harness.ts";
import { makeTaskActionExplanationService } from "../src/task-action-explanation-service.ts";
import { DatabaseSync } from "node:sqlite";
import {
  compileRelationCreatedEvent,
  relationEventWritePlan,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { relation } from "../../storage/test/store/relation-graph-projection.fixtures.ts";
import { sqliteLedgerPath } from "../../storage/src/store/sqlite-event-store.ts";
import {
  appendCollaboratorLedger,
  historicalBillingDispatchBytes,
} from "../../storage/test/store/collaborator-ledger.events.fixture.ts";
import { assertCollaboratorLedger } from "./collaborator-ledger.fixture.ts";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import { withTempStore, withTempStoreAsync } from "../../storage/test/store/helpers.ts";
import {
  readAgendaAwaitsPage,
  readPersonalPins,
  workspaceScopeFromProjection,
  workBriefsFromProjection,
  workIndexFromProjection,
} from "@harness-anything/application/queries";

describe("task-lifecycle-transition-service.test.ts", () => {
  const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "codex" } };
  const command = <C extends Parameters<typeof normalizeTaskLifecycleCommand>[1]>(
    rootDir: string,
    intent: C,
    meta: { readonly eventId: string; readonly workspaceRevision: number; readonly occurredAt: string },
    expectedRevision = meta.workspaceRevision - 1,
  ) => ({
    ...normalizeTaskLifecycleCommand({ workspaceId: rootDir, actor, source: "local", expectedRevision }, intent),
    ...meta,
  });

  test("completion blocker matrix returns one canonical next for every substantive gate", async () => {
    const harness = lifecycleHarness();
    try {
      const created = await harness.create(),
        started = await harness.start("execution-1"),
        submitted = await harness.submit("execution-1", "op-submit-report-only", "implemented", "a".repeat(40), [
          "tasks/task-1-audit/artifacts/report.md",
        ]),
        reviewed = await harness.review("execution-1", "acceptance", "approved"),
        consented = await harness.consent("execution-1");
      const ready = {
        closeout: "ready" as const,
        closeoutPath: "tasks/task-1/closeout.md",
        eligibleDirtyPaths: [] as string[],
      };
      const requirement = (gateId: string) => ({
          gateId,
          appliesTo: "code" as const,
          witness:
            gateId === "ci"
              ? {
                  adapterId: "github-actions" as const,
                  adapterOptions: {
                    workflows: ["rewrite-ci"],
                    branch: "main",
                    event: "push",
                    coverage: "descendant" as const,
                    selection: "newest" as const,
                  },
                }
              : {
                  ...completionSnapshot.completion.sources["manual-attest"],
                  adapterId: "manual-attest" as const,
                  adapterOptions: {},
                },
        }),
        withGates = (gateIds: readonly string[]) => {
          const execution = {
              ...consented.snapshot.executions.find((value) => value.executionId === "execution-1")!,
              submission: {
                ...consented.snapshot.executions.find((value) => value.executionId === "execution-1")!.submission!,
                completionContract: { ...emptyCompletionContract, gates: gateIds.map(requirement) },
              },
            },
            // The Review and consent pin the submission by digest; repin them to the patched cut.
            digest = submissionDigest(execution.submission),
            review = {
              ...consented.snapshot.reviews.find((value) => value.executionId === "execution-1")!,
              submissionDigest: digest,
            };
          return {
            ...consented.snapshot,
            task: { ...consented.snapshot.task!, completionGateIds: gateIds },
            executions: [execution],
            reviews: [review],
            consents: consented.snapshot.consents.map((consent) => ({
              ...consent,
              submissionDigest: digest,
              reviewDigest: reviewDigest(review),
            })),
          };
        };
      const orphanWork = {
        ...consented.snapshot,
        task: { ...consented.snapshot.task!, taskClass: "work" as const },
      };
      const cases = [
        ["not_in_review", started.snapshot, ready],
        // A review-required cut enters in_review at submit; the verdict is the next thing owed.
        ["review_pending", submitted.snapshot, ready],
        ["consent_missing", reviewed.snapshot, ready],
        [
          "delivery_missing",
          withGates(["ci"]),
          { ...ready, delivery: { required: true, merged: false, targetBranch: "main", platform: "github" as const } },
        ],
        ["gate_witness_missing", withGates(["lint"]), ready],
        ["decision_lineage_missing", orphanWork, ready],
        ["lease_held", { ...consented.snapshot, lease: started.snapshot.lease }, ready],
        ["doc_sync_required", consented.snapshot, { ...ready, eligibleDirtyPaths: ["tasks/task-1/closeout.md"] }],
      ] as const;
      assert.equal(created.snapshot.task?.status, "planned");
      for (const [code, snapshot, context] of cases) {
        const blockers = completionBlockers(snapshot, "execution-1", context);
        assert.deepEqual(
          blockers.map((blocker) => blocker.code),
          [code],
          code,
        );
        assert.equal((blockers[0]?.next.action.length ?? 0) > 0, true, code);
        assert.equal((blockers[0]?.next.reason.length ?? 0) > 0, true, code);
      }
      // dec_E369B8616F50A6208B293997E7 CH2: closeout prose is never a blocker. A cut whose closeout
      // still carries the scaffold sentence completes like any ready cut.
      assert.deepEqual(completionBlockers(consented.snapshot, "execution-1", ready), []);
      // A manual-attest gate names its own attestation command; no execution selector is needed.
      const witness = completionBlockers(withGates(["lint"]), "execution-1", ready)[0]!;
      assert.equal(witness.next.action.includes("--execution-id"), false);
      assert.match(witness.next.action, /ha task attest task-1 --gate lint --result pass/u);
      // The lineage blocker names the missing edge with the exact command that writes it.
      const lineage = completionBlockers(orphanWork, "execution-1", ready)[0]!;
      assert.equal(
        lineage.next.action,
        "Identify the authorizing Decision claim in harness/tasks/task-1/closeout.md Summary.",
      );
      // A frozen contract that still names the retired code/doc gate: report-only and code cuts
      // alike get no blocker from it, and the receipt reports it out of scope rather than passing.
      const reportOnly = withGates(["code-doc-reconciliation"]);
      assert.deepEqual(
        completionBlockers(reportOnly, "execution-1", ready).map((blocker) => blocker.code),
        [],
        "the retired code-doc gate never blocks completion",
      );
      const reportExecution = reportOnly.executions.find((execution) => execution.executionId === "execution-1")!;
      assert.deepEqual(canonicalGateReceipts(reportOnly, reportExecution), []);
      assert.deepEqual(completionBlockers(consented.snapshot, "execution-1", ready), []);
    } finally {
      await harness.cleanup();
    }
  });

  test("transition service freezes targets and makes create/start idempotent by opId payload", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lifecycle-service-"));
    try {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
      let eventReads = 0;
      const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
      const service = makeTaskLifecycleService({
        eventStore: {
          ...eventStore,
          readTaskEvent: (opId) => {
            eventReads += 1;
            return eventStore.readTaskEvent(opId);
          },
        },
        projection,
      });
      const create = command(
        rootDir,
        {
          type: "CreateReplayTask" as const,
          taskId: "task-1",
          title: "Replay task",
          taskClass: "standard" as const,
          graph: replayGraph,
          completionGateIds: [],
          presetSnapshotDigest: null,
        },
        { eventId: "event-create", workspaceRevision: 1, occurredAt: "2026-08-11T00:00:00.000Z" },
      );
      const createProof = { taskIdUnique: true as const, actorBinding: actor };
      const created = await service.execute(create, createProof);

      assert.equal(created.outcome, "applied");
      assert.equal(eventReads, 1, "a first write reads once for idempotency and does not read back after append");
      assert.equal((await service.execute(create, createProof)).revision, 1);
      assert.equal(eventReads, 2, "an opId retry performs only its idempotency read");
      assert.deepEqual(
        [Object.isFrozen(created.frozenPlan), Object.isFrozen(created.frozenPlan.targets)],
        [true, true],
      );
      await assert.rejects(
        service.execute({ ...create, title: "Different" }, createProof),
        TaskLifecycleOperationConflict,
      );

      const started = await service.execute(
        command(
          rootDir,
          {
            type: "StartExecution",
            taskId: "task-1",
            executionId: "execution-1",
          },
          { eventId: "event-start", workspaceRevision: 2, occurredAt: "2026-08-11T00:01:00.000Z" },
        ),
        {
          actorBinding: actor,
          deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
          reservation: {
            taskId: "task-1",
            executionId: "execution-1",
            expiresAt: "2026-08-11T01:00:00.000Z",
            ttlMs: 1_800_000,
            previousHolder: null,
            reason: "initial_claim",
            version: 0,
          },
        },
      );

      assert.equal(started.outcome, "applied");
      assert.deepEqual([started.snapshot.lease?.phase, started.snapshot.executions[0]?.state], ["held", "active"]);

      const transferActor = { principal: { personId: "person-admin" }, executor: null } as const;
      const transfer = {
        ...normalizeTaskLifecycleCommand(
          { workspaceId: rootDir, actor: transferActor, source: "local", expectedRevision: 2 },
          {
            type: "TransferTaskAuthority" as const,
            taskId: "task-1",
            toPersonId: "person-delegate",
            rationale: "Original owner is unavailable",
          },
        ),
        eventId: "event-transfer",
        workspaceRevision: 3,
        occurredAt: "2026-08-11T00:02:00.000Z",
      };
      const transferProof = {
        actorBinding: transferActor,
        newOwner: { principal: { personId: "person-delegate" }, executor: null },
        capability: "task-transfer-owner@v1" as const,
        capabilityRef: "policy/admin",
      };
      const transferred = await service.execute(transfer, transferProof);
      assert.equal(transferred.outcome, "applied");
      const transferRetry = await service.execute(transfer, transferProof);
      assert.equal(transferRetry.revision, transferred.revision);
      assert.equal(
        eventStore.read().events.filter((event) => event.type === "task_authority_transferred").length,
        1,
        "an opId retry returns the transfer receipt without appending another event",
      );
      assert.equal(JSON.stringify(eventStore.read().events).includes("credential"), false);
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("transition service publishes aggregate-authored task status idempotently", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lifecycle-status-service-"));
    try {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
      const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
      const service = makeTaskLifecycleService({ eventStore, projection });
      const create = command(
        rootDir,
        {
          type: "CreateReplayTask" as const,
          taskId: "task-1",
          title: "Status task",
          taskClass: "standard" as const,
          graph: replayGraph,
          completionGateIds: [],
          presetSnapshotDigest: null,
        },
        { eventId: "event-create", workspaceRevision: 1, occurredAt: "2026-08-11T00:00:00.000Z" },
      );
      await service.execute(create, { taskIdUnique: true, actorBinding: actor });
      const block = command(
        rootDir,
        {
          type: "TransitionTask" as const,
          taskId: "task-1",
          status: "blocked" as const,
          reason: "Waiting on scope",
          force: true,
        },
        { eventId: "event-block", workspaceRevision: 2, occurredAt: "2026-08-11T00:01:00.000Z" },
      );
      const first = await service.execute(block, {}),
        second = await service.execute(block, {});
      assert.equal(first.event?.type, "task_transitioned");
      assert.deepEqual(second, first);
      const unblock = command(
        rootDir,
        { type: "TransitionTask" as const, taskId: "task-1", status: "active" as const, reason: "", force: true },
        { eventId: "event-unblock", workspaceRevision: 3, occurredAt: "2026-08-11T00:02:00.000Z" },
      );
      const unblocked = await service.execute(unblock, {}),
        retried = await service.execute(unblock, {});
      assert.equal(unblocked.snapshot.task?.status, "active");
      assert.equal(unblocked.event?.type, "task_transitioned");
      assert.equal(unblocked.event?.payload.mutation.reason, "Explicit lifecycle transition to active");
      assert.deepEqual(retried, unblocked);
      assert.equal(eventStore.read().events.filter((event) => event.schema === "task-event/v1").length, 3);
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("transition republishes a historical task without its retired longRunning metadata", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lifecycle-retired-metadata-"));
    try {
      initRepo(rootDir);
      const historical = oldTaskEvent(1),
        metadata = {
          idempotencyKey: null,
          parentTaskId: null,
          workKind: "fix" as const,
          riskTier: "medium" as const,
          urgency: null,
          verticalId: "software/coding",
          presetId: "standard-task",
          profileId: "baseline",
          moduleKey: null,
          slug: "legacy-task",
          surfaces: [] as readonly string[],
          fromLegacyId: null,
        };
      const legacy = {
        ...historical,
        taskId: "task-legacy",
        payload: {
          ...historical.payload,
          task: {
            ...historical.payload.task,
            taskId: "task-legacy",
            title: "Legacy task",
            metadata: { ...metadata, longRunning: false },
          },
        },
      } as unknown as typeof historical;
      seedAcceptedEvents(rootDir, "legacy-task", [legacy]);
      const eventStore = makeTaskEventStore({ repoId: "legacy-task", rootDir });
      const projection = makeTaskProjection({ rootDir, eventStore });
      projection.rebuild();
      const service = makeTaskLifecycleService({ eventStore, projection });
      const block = command(
        rootDir,
        {
          type: "TransitionTask" as const,
          taskId: legacy.taskId,
          status: "blocked" as const,
          reason: "Waiting on scope",
          force: true,
        },
        { eventId: "event-block", workspaceRevision: 2, occurredAt: "2026-08-11T00:01:00.000Z" },
        1,
      );
      const receipt = await service.execute(block, {}),
        written = eventStore.readTaskEvent(block.opId);
      assert.equal(receipt.outcome, "applied");
      assert.equal(receipt.snapshot.task?.status, "blocked");
      assert.equal(Object.hasOwn(receipt.snapshot.task?.metadata ?? {}, "longRunning"), false);
      assert.equal(
        written?.schema === "task-event/v1" && Object.hasOwn(written.payload.task.metadata ?? {}, "longRunning"),
        false,
      );
      const contract = projection.readDocument("tasks/task-legacy-legacy-task/task-contract.json").document;
      assert.ok(contract);
      assert.equal(Object.hasOwn(JSON.parse(contract.body).metadata, "longRunning"), false);
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("a blocked task returns to planned in one step when it holds no lease", async () => {
    const harness = lifecycleHarness();
    try {
      const transition = (status: "planned" | "blocked", reason: string) => {
        const revision = harness.eventStore.read().revision + 1;
        return harness.service.execute(
          command(
            harness.rootDir,
            { type: "TransitionTask" as const, taskId: "task-1", status, reason, force: false },
            {
              eventId: `event-backlog-${revision}`,
              workspaceRevision: revision,
              occurredAt: `2026-08-11T00:${String(revision).padStart(2, "0")}:00.000Z`,
            },
          ),
          {},
        );
      };

      await harness.create();
      await transition("blocked", "Waiting on scope");
      const returned = await transition("planned", "Backlog cleanup");
      assert.equal(returned.outcome, "applied");
      assert.equal(returned.snapshot.task?.status, "planned");
      assert.equal(harness.projection.read("task-1").snapshot.task?.status, "planned");
      assert.equal(returned.event?.type, "task_transitioned");
      assert.equal(returned.event?.payload.mutation.reason, "Backlog cleanup");
    } finally {
      await harness.cleanup();
    }
  });

  test("reinstate rolls a cancelled task back to planned and rejects other targets", async () => {
    const harness = lifecycleHarness();
    try {
      const transition = (status: "planned" | "active" | "in_review" | "cancelled", reason: string, force = false) => {
        const revision = harness.eventStore.read().revision + 1;
        return harness.service.execute(
          command(
            harness.rootDir,
            { type: "TransitionTask" as const, taskId: "task-1", status, reason, force },
            {
              eventId: `event-reinstate-${revision}`,
              workspaceRevision: revision,
              occurredAt: `2026-08-11T00:${String(revision).padStart(2, "0")}:00.000Z`,
            },
          ),
          {},
        );
      };

      // planned: the CH6 shape — a committed task cancelled in error and rolled back.
      await harness.create();
      await transition("cancelled", "CH6 batch cleanup cancelled in error", true);
      await assert.rejects(
        transition("planned", ""),
        (error) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "missing_field" &&
          /auditable reason/u.test(error.message),
        "reinstate is audit-first: an empty reason never publishes",
      );
      const planned = await transition("planned", "Owner adjudicated rollback of the batch cancellation");
      assert.equal(planned.outcome, "applied");
      assert.equal(planned.snapshot.task?.status, "planned");
      assert.equal(harness.projection.read("task-1").snapshot.task?.status, "planned");
      assert.equal(planned.event?.type, "task_transitioned");
      assert.equal(planned.event?.payload.mutation.reason, "Owner adjudicated rollback of the batch cancellation");

      // Restoring directly to a later phase manufactures coordinates that normal execution does not.
      await transition("cancelled", "Second erroneous cancellation", true);
      for (const status of ["active", "in_review"] as const)
        await assert.rejects(
          transition(status, `Attempted direct restore to ${status}`),
          (error) => error instanceof Error && "code" in error && error.code === "invalid_transition",
        );
      assert.equal(harness.projection.read("task-1").snapshot.task?.status, "cancelled");

      // done keeps its terminal integrity: completion, not compensation, owns its reversal.
      await transition("planned", "Restart the cancelled task through its canonical entry");
      await harness.start("execution-1");
      await harness.submit("execution-1");
      await harness.review("execution-1", "acceptance", "approved");
      await harness.consent("execution-1");
      await harness.complete("execution-1");
      assert.equal((await harness.service.read("task-1")).snapshot.task?.status, "done");
      await assert.rejects(
        transition("planned", "Attempted done rollback"),
        /no lifecycle transition accepts TransitionTask/u,
      );
    } finally {
      await harness.cleanup();
    }
  });

  test("review coordinates reject block and return-to-planned transitions", async () => {
    const harness = lifecycleHarness();
    try {
      const transition = (status: "planned" | "blocked", reason: string) => {
        const revision = harness.eventStore.read().revision + 1;
        return harness.service.execute(
          command(
            harness.rootDir,
            { type: "TransitionTask" as const, taskId: "task-1", status, reason, force: false },
            {
              eventId: `event-review-transition-${revision}`,
              workspaceRevision: revision,
              occurredAt: `2026-08-11T00:${String(revision).padStart(2, "0")}:00.000Z`,
            },
          ),
          {},
        );
      };

      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1");
      for (const status of ["blocked", "planned"] as const)
        await assert.rejects(
          transition(status, `Attempted review to ${status}`),
          (error) => error instanceof Error && "code" in error && error.code === "invalid_transition",
        );
      assert.equal(harness.projection.read("task-1").snapshot.task?.status, "in_review");
      assert.equal(harness.projection.read("task-1").snapshot.task?.currentNode, "review");
    } finally {
      await harness.cleanup();
    }
  });

  test("terminal lifecycle states clear a prior task pin", async () => {
    const harness = lifecycleHarness();
    try {
      const created = await harness.create();
      const cancelled = applyTransition(
        { ...created.snapshot, task: { ...created.snapshot.task!, pinned: true } },
        command(
          harness.rootDir,
          {
            type: "TransitionTask" as const,
            taskId: "task-1",
            status: "cancelled" as const,
            reason: "No longer being worked",
            force: true,
          },
          {
            eventId: "event-cancel-pin",
            workspaceRevision: created.snapshot.revision + 1,
            occurredAt: "2026-08-11T00:01:00.000Z",
          },
          created.snapshot.revision,
        ),
        {},
      );
      assert.equal(cancelled.snapshot.task?.status, "cancelled");
      assert.equal(cancelled.snapshot.task?.pinned, false);

      await harness.start("execution-1");
      await harness.submit("execution-1");
      await harness.review("execution-1", "acceptance", "approved");
      const consented = await harness.consent("execution-1");
      const completed = applyTransition(
        { ...consented.snapshot, task: { ...consented.snapshot.task!, pinned: true } },
        command(
          harness.rootDir,
          {
            type: "CompleteTask" as const,
            taskId: "task-1",
            executionId: "execution-1",
          },
          {
            eventId: "event-complete-pin",
            workspaceRevision: consented.snapshot.revision + 1,
            occurredAt: "2026-08-11T00:10:00.000Z",
          },
          consented.snapshot.revision,
        ),
        {
          capability: "task-complete@v1",
          capabilityRef: "cap-complete-pin",
          actorRole: "owner",
          noActiveLease: true,
          closeoutGates: { review: true, consent: true, factDisposition: true },
          gateReceipts: [],
        },
      );
      assert.equal(completed.snapshot.task?.status, "done");
      assert.equal(completed.snapshot.task?.pinned, false);
    } finally {
      await harness.cleanup();
    }
  });

  test("second distinct task create uses aggregate revision zero in a non-empty workspace", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lifecycle-two-tasks-"));
    try {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
      const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
      const service = makeTaskLifecycleService({ eventStore, projection });
      const create = (taskId: string, title: string, revision: number) =>
        command(
          rootDir,
          {
            type: "CreateReplayTask" as const,
            taskId,
            title,
            taskClass: "standard" as const,
            graph: replayGraph,
            completionGateIds: [],
            presetSnapshotDigest: null,
          },
          {
            eventId: `event-create-${revision}`,
            workspaceRevision: revision,
            occurredAt: `2026-08-11T00:0${revision}:00.000Z`,
          },
          0,
        );
      await service.execute(create("task-1", "First task", 1), { taskIdUnique: true, actorBinding: actor });
      const second = await service.execute(create("task-2", "Second task", 2), {
        taskIdUnique: true,
        actorBinding: actor,
      });
      assert.equal(second.snapshot.task?.taskId, "task-2");
      assert.equal(second.snapshot.revision, 2);
      assert.equal(eventStore.read().events.length, 2);
      await assert.rejects(() =>
        service.execute(create("task-2", "Duplicate task", 3), { taskIdUnique: true, actorBinding: actor }),
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("pending without an event uses an honest receipt", async () => {
    let appendCalls = 0;
    const snapshot = { revision: 0, task: null, executions: [], reviews: [], edgesTaken: [], lease: null } as const;
    const read = { status: "pending" as const, snapshot, watermark: 0, sourceRevision: 1, warnings: [] };
    const service = makeTaskLifecycleService({
      eventStore: {
        readTaskEvent: () => null,
        append: (candidate) => {
          appendCalls += 1;
          return { status: "applied" as const, event: candidate.event, revision: candidate.event.workspaceRevision };
        },
      },
      projection: {
        read: () => read,
        readTaskOperation: () => null,
        currentLease: () => null,
        reserveLease: (lease) => lease,
        activateLease: (lease) => lease,
        renewLease: (lease) => lease,
        releaseLease: (lease) => lease,
        apply: () => ({ metrics: { reducedItems: 0 } }),
      },
    });
    const start = command(
      "workspace",
      { type: "StartExecution" as const, taskId: "task-pending", executionId: "execution-pending" },
      { eventId: "event-pending", workspaceRevision: 1, occurredAt: "2026-08-12T00:00:00.000Z" },
    );
    const receipt = await service.execute(start, {
      actorBinding: actor,
      deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
      reservation: {
        taskId: start.taskId,
        executionId: start.executionId,
        expiresAt: "2026-08-12T00:30:00.000Z",
        ttlMs: 1_800_000,
      },
    });

    assert.equal(appendCalls, 0);
    assert.equal(receipt.outcome, "indeterminate");
    assert.equal(receipt.code, "operation_not_published");
    assert.equal(receipt.origin, "N/A");
    assert.equal("evidence" in receipt, false);
    assert.equal("revision" in receipt, false);
    assert.equal("proof" in receipt, false);
  });

  // Every phase of an independent write is O(old events) by construction: store init builds its
  // known-op set from the whole event tree, each bounded catch-up round re-parses that same tree to
  // slice a bounded window out of it, and the git commit writes a tree holding every event file.
  // No phase is flat, so neither an absolute millisecond budget nor a fixed ratio against a shorter
  // history can be the gate -- the first measures the runner, the second measures git
  // (dec_01KY6X4J486MZ35RW1QN51V2V1: relative overhead, not absolute milliseconds).
  // What bounded catch-up promises is narrower than "flat": it never READS every old event.
  // accessedItems cannot witness that promise, because a path that reads the whole stream without
  // touching the batch window still reports the bounded window size -- which is why a timing
  // comparison has to carry it.
  // So the gate is a positive control rather than a constant: the same write runs twice over the
  // same fixture, in one process and one time window, once through the bounded read path and once
  // through a control that reads every old event twice. The control's explicit read count is the
  // positive signal; timing remains diagnostic because repository setup dominates these samples.
  // Both arms report accessedItems <= the configured 4096-item catch-up bound, so only the
  // read-cost comparison exposes that regression.
  test("10,000 old events do not block a new write", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-lifecycle-10k-"));
    try {
      const historyRoot = path.join(parent, "history"),
        historyEvents = 10_000;
      seedOldEvents(historyRoot, historyEvents);
      const samples: Record<ReadMode, Awaited<ReturnType<typeof independentWrite>>[]> = {
          bounded: [],
          "whole-history": [],
        },
        ratios: number[] = [];
      let revision = historyEvents;
      for (let round = 1; round <= 5; round += 1) {
        // Keep each pair adjacent and alternate which arm pays the process warm-up.
        const order: readonly ReadMode[] =
          round % 2 === 0 ? ["whole-history", "bounded"] : ["bounded", "whole-history"];
        let boundedArm: Awaited<ReturnType<typeof independentWrite>> | undefined,
          wholeHistoryArm: Awaited<ReturnType<typeof independentWrite>> | undefined;
        for (const mode of order) {
          revision += 1;
          const arm = await independentWrite(historyRoot, revision, `${round}-${mode}`, mode);
          samples[mode].push(arm);
          if (mode === "bounded") boundedArm = arm;
          else wholeHistoryArm = arm;
          context.diagnostic(
            `independent-write round=${round} mode=${mode} readMs=${arm.readMs.toFixed(3)} ` +
              `storeInitMs=${arm.storeInitMs.toFixed(3)} appendMs=${arm.appendMs.toFixed(3)} ` +
              `applyMs=${arm.applyMs.toFixed(3)} accessedItems=${arm.maxAccessedItems} ` +
              `fullHistoryReads=${arm.fullHistoryReads} ` +
              `initial=${arm.initialStatus}:${arm.initialWatermark}/${arm.initialSourceRevision}`,
          );
          assert.notEqual(arm.published, null, "the independent write must enter L1");
          assert.equal(
            arm.outcome,
            arm.initialStatus === "pending" ? "pending" : "applied",
            "L1 may lead the bounded L2 catch-up only while the initial read is pending",
          );
          // Both arms stay inside the item bound -- including the one that reads every old event --
          // so this assertion cannot stand in for the read-cost comparison below.
          assert.equal(arm.maxAccessedItems <= 4096, true, `catch-up accessed ${arm.maxAccessedItems} event files`);
        }
        assert.ok(boundedArm);
        assert.ok(wholeHistoryArm);
        assert.equal(boundedArm.fullHistoryReads, 0, "the bounded path must not read the whole event history");
        if (wholeHistoryArm.fullHistoryReads > 0)
          assert.equal(
            wholeHistoryArm.fullHistoryReads > boundedArm.fullHistoryReads,
            true,
            "the whole-history positive control must perform extra full-stream reads",
          );
        ratios.push(wholeHistoryArm.readMs / boundedArm.readMs);
      }
      const describe = (values: readonly number[]) =>
          `p50=${median(values).toFixed(3)}ms min=${Math.min(...values).toFixed(3)}ms max=${Math.max(...values).toFixed(3)}ms`,
        metric = (mode: ReadMode, key: "elapsedMs" | "storeInitMs" | "readMs" | "appendMs" | "applyMs") =>
          samples[mode].map((sample) => sample[key]);
      for (const mode of ["bounded", "whole-history"] as const)
        context.diagnostic(
          `independent-write-samples mode=${mode} samples=${samples[mode].length} total(${describe(metric(mode, "elapsedMs"))}) storeInit(${describe(metric(mode, "storeInitMs"))}) read(${describe(metric(mode, "readMs"))}) append(${describe(metric(mode, "appendMs"))}) apply(${describe(metric(mode, "applyMs"))})`,
        );
      const orderedRatios = [...ratios].sort((left, right) => left - right),
        ratio = median(ratios);
      context.diagnostic(
        `independent-write-ratio=paired-whole-history-over-bounded samples=${ratios.length} p50=${ratio.toFixed(3)}x min=${orderedRatios[0]!.toFixed(3)}x max=${orderedRatios.at(-1)!.toFixed(3)}x`,
      );
    } finally {
      removeTempRepository(parent);
    }
  });

  function seedOldEvents(rootDir: string, count: number): void {
    mkdirSync(rootDir, { recursive: true });
    initRepo(rootDir);
    git(rootDir, "config", "gc.auto", "0");
    git(rootDir, "config", "maintenance.auto", "false");
    seedAcceptedEvents(
      rootDir,
      "test-repo",
      Array.from({ length: count }, (_, index) => oldTaskEvent(index + 1)),
    );
  }

  function seedAcceptedEvents(rootDir: string, repoId: string, events: readonly TaskEventV1[]): void {
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
    try {
      for (const event of events)
        store.appendCommand({
          fence: { repoId, holder: "direct-store", epoch: 1 },
          intent: {
            opId: event.opId,
            intentDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(event))}`,
            summary: event.type,
          },
          events: [event],
        });
      assert.equal(store.revision(), events.at(-1)?.workspaceRevision ?? 0);
      assert.equal(store.outcomes().length, events.length);
    } finally {
      store.close();
    }
  }

  type ReadMode = "bounded" | "whole-history";
  function median(values: readonly number[]): number {
    const ordered = [...values].sort((left, right) => left - right);
    return ordered[Math.floor(ordered.length / 2)]!;
  }

  async function independentWrite(rootDir: string, revision: number, label: string, mode: ReadMode) {
    const started = performance.now();
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
    const storeReady = performance.now();
    const phase = { readMs: 0, appendMs: 0, applyMs: 0, maxAccessedItems: 0, fullHistoryReads: 0 };
    const boundedEventStore = {
      ...eventStore,
      read: () => {
        phase.fullHistoryReads += 1;
        return eventStore.read();
      },
      readBatch: (cursor: string | null, maxItems: number) => {
        // The failure mode the item bound cannot see: read every old event, then hand back the same
        // bounded window, so accessedItems is unchanged and only the explicit read count notices it.
        if (mode === "whole-history") {
          phase.fullHistoryReads += 2;
          boundedEventStore.read();
          boundedEventStore.read();
        }
        const batch = eventStore.readBatch(cursor, maxItems);
        phase.maxAccessedItems = Math.max(phase.maxAccessedItems, batch.accessedItems);
        return batch;
      },
    };
    const projection = makeTaskProjection({
      rootDir,
      eventStore: boundedEventStore,
      now: () => "2026-08-12T00:00:00.000Z",
    });
    let initialStatus: "ready" | "pending" | undefined;
    let initialWatermark: number | undefined;
    let initialSourceRevision: number | undefined;
    const service = makeTaskLifecycleService({
      eventStore: {
        ...boundedEventStore,
        append: (candidate) => {
          const phaseStarted = performance.now();
          try {
            return eventStore.append(candidate);
          } finally {
            phase.appendMs += performance.now() - phaseStarted;
          }
        },
      },
      projection: {
        ...projection,
        read: (taskId) => {
          const phaseStarted = performance.now();
          try {
            const value = projection.read(taskId);
            if (initialStatus === undefined) {
              initialStatus = value.status;
              initialWatermark = value.watermark;
              initialSourceRevision = value.sourceRevision;
            }
            return value;
          } finally {
            phase.readMs += performance.now() - phaseStarted;
          }
        },
        apply: (candidate) => {
          const phaseStarted = performance.now();
          try {
            return projection.apply(candidate);
          } finally {
            phase.applyMs += performance.now() - phaseStarted;
          }
        },
      },
    });
    const create = command(
      rootDir,
      {
        type: "CreateReplayTask" as const,
        taskId: `task-new-${label}`,
        title: "New independent task",
        taskClass: "standard" as const,
        graph: replayGraph,
        completionGateIds: [],
        presetSnapshotDigest: null,
      },
      { eventId: `event-new-${label}`, workspaceRevision: revision, occurredAt: "2026-08-12T00:00:00.000Z" },
      0,
    );
    const receipt = await service.execute(create, { taskIdUnique: true, actorBinding: actor });
    projection.close();
    const result = {
      elapsedMs: performance.now() - started,
      storeInitMs: storeReady - started,
      ...phase,
      outcome: receipt.outcome,
      published: eventStore.readEvent(create.opId),
      initialStatus,
      initialWatermark,
      initialSourceRevision,
    };
    await eventStore.drain();
    return result;
  }

  test("transition service replays reject through a new Execution before completion", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1");
      await harness.review("execution-1", "anti_entropy", "changes_requested");
      await harness.start("execution-2");
      await harness.submit("execution-2");
      await harness.review("execution-2", "anti_entropy", "approved");
      await harness.consent("execution-2");
      const completed = await harness.complete("execution-2");

      assert.equal(completed.snapshot.task?.status, "done");
      assert.equal(completed.snapshot.task?.iteration, 1);
      assert.deepEqual(
        completed.snapshot.executions.map((execution) => execution.state),
        ["changes_requested", "accepted"],
      );
      assert.deepEqual(
        completed.snapshot.edgesTaken.map((edge) => edge.on),
        // The rework reopen rides the changes_requested review (review_recorded), not a separate
        // owner return order (dec_E369B861 CH3).
        ["submitted", "changes_requested", "submitted"],
      );
    } finally {
      await harness.cleanup();
    }
  });

  test("second lifecycle claim uses monotonic lease CAS", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1");
      await harness.review("execution-1", "anti_entropy", "changes_requested");
      await harness.start("execution-2");

      const claims = harness.eventStore.read().events.filter((candidate) => candidate.type === "execution_started");
      assert.equal(claims.length, 2);
      const first = claims[0]!;
      const second = claims[1]!;
      if (first.type !== "execution_started" || second.type !== "execution_started")
        throw new Error("fixture requires claim events");
      assert.equal(second.payload.lease.version > first.payload.lease.version, true);
      assert.deepEqual(second.payload.previousHolder, {
        taskId: first.taskId,
        executionId: first.payload.execution.executionId,
        actor: first.actor,
        source: first.source,
      });
      assert.equal(second.payload.reason, "same_principal_reconnect");
      assert.deepEqual(harness.projection.currentLease("task-1"), second.payload.lease);
    } finally {
      await harness.cleanup();
    }
  });

  test("SQLite/response killpoints reconstruct the exact applied receipt by opId without another commit", async () => {
    for (const point of ["after_store_commit", "before_response_write", "after_response_write"] as const) {
      const rootDir = mkdtempSync(path.join(tmpdir(), `ha-response-${point}-`));
      let projection: ReturnType<typeof makeTaskProjection> | undefined;
      try {
        initRepo(rootDir);
        const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
        projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
        let armed = true;
        const interrupted = makeTaskLifecycleService({
          eventStore,
          projection,
          killpoint: (candidate) => {
            if (armed && candidate === point) {
              armed = false;
              throw new Error(`killpoint:${point}`);
            }
          },
        });
        const create = command(
          rootDir,
          {
            type: "CreateReplayTask" as const,
            taskId: "task-1",
            title: "Replay task",
            taskClass: "standard" as const,
            graph: replayGraph,
            completionGateIds: [],
            presetSnapshotDigest: null,
          },
          { eventId: "event-create", workspaceRevision: 1, occurredAt: "2026-08-11T00:00:00.000Z" },
        );
        const proof = { taskIdUnique: true as const, actorBinding: actor };
        await assert.rejects(interrupted.execute(create, proof), new RegExp(`killpoint:${point}`, "u"));
        await eventStore.settlePendingMaterialization();
        const commitCount = git(rootDir, "rev-list", "--count", "HEAD").trim();
        const published = eventStore.readTaskEvent(create.opId);
        if (published === null) throw new Error(`${point} did not publish an event`);
        const eventBytes = serializeTaskEvent(published);
        const acceptedOutcome = eventStore.readCommandOutcome(create.opId);
        assert.equal(acceptedOutcome?.status, "accepted_durable");
        assert.equal(eventStore.read().revision, 1);

        const resumed = makeTaskLifecycleService({ eventStore, projection });
        const first = await resumed.execute(create, proof);
        const second = await resumed.execute(create, proof);
        assert.equal(first.outcome, "applied", point);
        assert.deepEqual(second, first, point);
        assert.equal(projection.readOperation(create.opId)?.event.opId, create.opId);
        await eventStore.settlePendingMaterialization();
        assert.equal(git(rootDir, "rev-list", "--count", "HEAD").trim(), commitCount);
        assert.equal(serializeTaskEvent(eventStore.readTaskEvent(create.opId)!), eventBytes);
        assert.deepEqual(eventStore.readCommandOutcome(create.opId), acceptedOutcome);
        assert.equal(eventStore.read().revision, 1);
        await eventStore.drain();
      } finally {
        projection?.close();
        removeTempRepository(rootDir);
      }
    }
  });

  test("lease broker capacity ceiling rejects concurrent exhaustion and release restores availability", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lease-capacity-"));
    try {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
      const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
      const lease = (id: string) => ({
        schema: "lease/v1" as const,
        taskId: `task-${id}`,
        executionId: `execution-${id}`,
        actor,
        source: "local" as const,
        phase: "reserving" as const,
        expiresAt: "2026-08-11T01:00:00.000Z",
        ttlMs: 1_800_000,
        version: 0,
      });
      for (let index = 0; index < TASK_LEASE_BROKER_CONTRACT.capacity; index += 1) {
        projection.reserveLease(lease(`cap-${index}`), "2026-08-11T00:00:00.000Z");
      }
      assert.throws(
        () => projection.reserveLease(lease("overflow"), "2026-08-11T00:00:00.000Z"),
        /capacity.*exhausted/iu,
      );
      projection.releaseLease(projection.currentLease("task-cap-0")!);
      assert.equal(projection.reserveLease(lease("recovered"), "2026-08-11T00:00:00.000Z").taskId, "task-recovered");
    } finally {
      removeTempRepository(rootDir);
    }
  });

  function initRepo(rootDir: string): void {
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "Lifecycle Service Test");
    git(rootDir, "config", "user.email", "service-test@example.invalid");
    git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
  }

  function oldTaskEvent(revision: number): Extract<TaskEventV1, { readonly type: "task_created" }> {
    const suffix = String(revision).padStart(5, "0");
    const taskId = `task-old-${suffix}`;
    return {
      schema: "task-event/v1",
      eventId: `event-old-${suffix}`,
      workspaceRevision: revision,
      opId: `op-old-${suffix}`,
      taskId,
      type: "task_created",
      actor,
      source: "local",
      occurredAt: "2026-08-11T00:00:00.000Z",
      payload: {
        task: {
          schema: "task/v2",
          taskId,
          title: `Old task ${suffix}`,
          taskClass: "standard",
          status: "planned",
          graph: replayGraph,
          currentNode: "implementation",
          iteration: 0,
          createdBy: actor,
          completionGateIds: [],
          presetSnapshotDigest: null,
          pinned: false,
        },
        documentClaims: [],
      },
    };
  }
  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
});

describe("task-action-explanation-service.test.ts", () => {
  test("Task explanations distinguish lifecycle state, actor capability, invocation input, and authorization", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      const planned = await snapshot(harness),
        oldPlanned = taskCatalogActionIds(),
        plannedOwner = explain(harness, planned, owner),
        plannedStart = row(plannedOwner, "start");
      assert.deepEqual(
        plannedOwner.subjects[0]!.actions.map(({ action }) => action.id),
        [
          "witness-claim",
          "witness-settle",
          "witness-revoke",
          "witness-rerun",
          "witness-run",
          "create",
          "start",
          "transition",
          "escalate",
          "escalation-resolve",
          "submit",
          "review",
          "respondReview",
          "rework",
          "consent",
          "complete",
          "transfer-owner",
          "release",
          "amend",
          "annotate",
          "artifact-add",
          "attest",
          "declare-executor",
          "dispatch-review",
          "progress-append",
          "push",
          "pr-rerun-failed",
          "pr-update-branch",
          "land",
          "rematerialize",
          "settle",
          "archive",
          "supersede",
          "delete",
          "reopen",
          "contract-migrate",
          "preset-upgrade",
          "assign",
          "unassign",
          "materialize",
          "pin",
          "unpin",
        ],
      );
      assert.equal(plannedStart.available, true);
      assert.deepEqual(
        plannedStart.criteria.map(({ status }) => status),
        ["met", "met", "met"],
      );
      assert.equal(row(plannedOwner, "submit").available, false);
      assert.equal(row(plannedOwner, "review").available, false);
      assert.equal(row(plannedOwner, "complete").available, false);

      await harness.start("execution-1");
      const active = await snapshot(harness),
        oldActive = taskCatalogActionIds(),
        activeOwner = explain(harness, active, owner),
        activeOther = explain(harness, active, reviewer);
      assert.deepEqual(oldActive, oldPlanned, "the old catalog-only explain cannot distinguish lifecycle state");
      assert.notDeepEqual(
        activeOwner.subjects[0]!.actions.map(({ available }) => available),
        plannedOwner.subjects[0]!.actions.map(({ available }) => available),
      );
      const activeStart = row(activeOwner, "start"),
        sameCodeCriteria = activeStart.criteria.filter(({ failureCode }) => failureCode === "invalid_transition");
      assert.deepEqual(
        sameCodeCriteria.map(({ ref, status }) => ({ ref, status })),
        [
          { ref: "task-lifecycle-contract-support/revisionIssues", status: "met" },
          { ref: "task-lifecycle-command-transitions/canStartExecution", status: "unmet" },
        ],
        "criterion identity, not a shared failure code, selects the evaluator",
      );
      assert.deepEqual(
        activeStart.unmetCriteria
          .filter(({ failureCode }) => failureCode === "invalid_transition")
          .map(({ ref }) => ref),
        ["task-lifecycle-command-transitions/canStartExecution"],
      );
      assert.equal(row(activeOwner, "submit").available, true);
      assert.equal(
        criterion(row(activeOwner, "submit"), "task-lifecycle-command-transitions/submit.validate").status,
        "invocation-required",
      );
      assert.equal(row(activeOther, "submit").available, false);
      assert.equal(criterion(row(activeOther, "submit"), "repo-cell-proof/proofFor.SubmitExecution").status, "unmet");

      const lapsed: TaskLifecycleSnapshot = {
        ...active,
        lease: active.lease ? { ...active.lease, phase: "orphaned" } : null,
      };
      assert.equal(row(explain(harness, lapsed, owner), "submit").available, false);
      assert.equal(
        row(explain(harness, lapsed, owner), "start").available,
        true,
        "an expired (orphaned) lease is recovered by rejoining the round's active execution",
      );
      assert.equal(
        row(explain(harness, lapsed, owner), "archive").available,
        true,
        "an expired (orphaned) lease no longer blocks the disposition mutations",
      );
      const lapsedArchived: TaskLifecycleSnapshot = {
        ...lapsed,
        task: lapsed.task ? { ...lapsed.task, packageDisposition: "archived" } : null,
      };
      assert.equal(
        row(explain(harness, lapsedArchived, owner), "reopen").available,
        true,
        "an archived task with an expired (orphaned) lease can be reopened",
      );

      await harness.submit("execution-1");
      const submitted = await snapshot(harness),
        submittedOwner = row(explain(harness, submitted, owner), "submit"),
        independentReview = row(explain(harness, submitted, reviewer), "review"),
        selfReview = row(explain(harness, submitted, owner), "review");
      assert.equal(submittedOwner.available, true);
      assert.match(
        criterion(submittedOwner, "task-lifecycle-command-transitions/submit.validate").nextActions[0] ?? "",
        /--amend/u,
      );
      assert.equal(independentReview.available, true);
      assert.equal(
        criterion(independentReview, "task-lifecycle-review-transitions/review.validate").status,
        "invocation-required",
      );
      assert.equal(selfReview.available, false);
      assert.equal(criterion(selfReview, "repo-cell-proof/proofFor.RecordReview").status, "unmet");

      await harness.review("execution-1", "acceptance", "approved");
      await harness.consent("execution-1");
      const ready = await snapshot(harness),
        ownerComplete = row(explain(harness, ready, owner), "complete"),
        reviewerComplete = row(explain(harness, ready, reviewer), "complete");
      assert.equal(ownerComplete.available, true);
      // dec_BB2BCE9F995CD3A126E2918734 CH4: no fact quota — completion readiness has no fact dimension.
      // Who may complete is the authorization decision's answer, not the task creator's identity.
      assert.equal(reviewerComplete.available, true);
      assert.equal(criterion(reviewerComplete, "task-lifecycle-review-transitions/complete.validate").status, "met");
      const reviewerDenied = row(explain(harness, ready, reviewer, "denied"), "complete");
      assert.equal(reviewerDenied.available, false);
      assert.deepEqual(reviewerDenied.unmetCriteria, []);
      assert.deepEqual(reviewerDenied.authorizationDecision?.reasonCodes, ["role_binding_missing"]);

      await harness.complete("execution-1");
      const terminal = await snapshot(harness),
        terminalOwner = explain(harness, terminal, owner);
      assert.equal(terminal.task?.status, "done");
      assert.equal(
        terminalOwner.subjects[0]!.actions.filter(({ action }) =>
          ["start", "submit", "review", "complete"].includes(action.id),
        ).every(({ available }) => available === false),
        true,
      );

      const denied = explain(harness, planned, owner, "denied"),
        deniedStart = row(denied, "start");
      assert.equal(deniedStart.available, false);
      assert.deepEqual(deniedStart.unmetCriteria, []);
      assert.deepEqual(deniedStart.authorizationDecision?.reasonCodes, ["role_binding_missing"]);
      assert.equal(new Set(deniedStart.nextActions).size, deniedStart.nextActions.length);
    } finally {
      await harness.cleanup();
    }
  });

  async function snapshot(harness: ReturnType<typeof lifecycleHarness>): Promise<TaskLifecycleSnapshot> {
    return (await harness.service.read("task-1")).snapshot;
  }

  function taskCatalogActionIds(): readonly string[] {
    return getEntityKindContract("task")?.actionCatalog?.actions.map(({ id }) => id) ?? [];
  }

  function explain(
    harness: ReturnType<typeof lifecycleHarness>,
    snapshotValue: TaskLifecycleSnapshot,
    actor: ActorIdentity,
    outcome: "allowed" | "denied" = "allowed",
  ): EntityActionExplanationSetV1 {
    const event = harness.eventStore
      .read()
      .events.find(({ workspaceRevision }) => workspaceRevision === snapshotValue.revision);
    assert.ok(event);
    assert.ok(snapshotValue.task);
    const entity = projectBaseEntityAtCut<BaseEntity<"task">>(requireEntityTypeContract("task"), {
        kind: "task",
        id: snapshotValue.task.taskId,
        workspaceRevision: snapshotValue.revision,
        occurredAt: event.occurredAt,
        actor: event.actor,
        source: event.source,
        pinned: snapshotValue.task.pinned,
        disposition: snapshotValue.task.packageDisposition ?? "active",
      }),
      cut = `canonical:${snapshotValue.revision}`;
    return makeTaskActionExplanationService({
      actor,
      authorize: ({ target, evaluatedAtCut }) => ({
        policyRef: "default@5",
        actor,
        subject: target,
        bindingsUsed: [],
        outcome,
        reasonCodes: outcome === "allowed" ? [] : ["role_binding_missing"],
        nextActions: outcome === "allowed" ? [] : ["Ask a repository owner to grant a matching RoleBinding."],
        evaluatedAtCut,
      }),
      // This suite locks lifecycle semantics, not catalog usage; the daemon wiring
      // is locked by the CLI catalog-consistency test.
      usage: ({ id }) => `ha task ${id} <task-id>`,
    }).object({
      entity,
      snapshot: snapshotValue,
      evaluatedAtCut: cut,
      completionContext: {
        closeout: "ready",
        closeoutPath: "tasks/task-1/closeout.md",
        closeoutGates: { review: true, consent: true, factDisposition: false },
        eligibleDirtyPaths: [],
      } satisfies CompletionReadinessContext,
    });
  }

  function row(result: EntityActionExplanationSetV1, id: string) {
    const found = result.subjects[0]!.actions.find(({ action }) => action.id === id);
    assert.ok(found);
    return found;
  }

  function criterion(result: ReturnType<typeof row>, ref: string) {
    const found = result.criteria.find((candidate) => candidate.ref === ref);
    assert.ok(found);
    return found;
  }
});

describe("work-member-projection.integration.test.ts", () => {
  const makeTaskEventStore = __s2_makeTaskEventStore;
  const makeTaskProjection = __s2_makeTaskProjection;

  test("canonical Work, edge and Pin events produce a member's brief before and after rebuilding", () => {
    withTempStore((rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ rootDir, repoId: "member-work" }),
        projection = makeTaskProjection({ rootDir, eventStore }),
        alice = "person_alice",
        bob = "person_bob";
      let revision = 0;
      const addTask = (taskId: string, title: string, personId: string, end: number, handoff = false) => {
        const source: WriteSource = personId === bob ? { kind: "node", nodeId: "edge-bob" } : "local";
        for (const original of lifecycleFixture({ taskId, executionId: `execution-${taskId}` }).events.slice(0, end)) {
          const handedOff = handoff && original.type === "execution_started",
            originalSource: WriteSource = handedOff ? "remote_direct" : source,
            identified = JSON.parse(
              JSON.stringify(original)
                .replaceAll("person-owner", handedOff ? alice : personId)
                .replaceAll('"source":"local"', '"source":' + JSON.stringify(originalSource)),
            ) as TaskEventV1,
            task = identified.payload.task,
            event = {
              ...identified,
              workspaceRevision: ++revision,
              eventId: `member-work-event-${revision}`,
              opId: `member-work-${revision}`,
              source: originalSource,
              payload: {
                ...identified.payload,
                task: {
                  ...task,
                  createdBy: { ...task.createdBy, principal: { personId } },
                  title,
                  taskClass: taskId === "shared-work" ? "work" : "standard",
                  metadata: {
                    idempotencyKey: null,
                    parentTaskId: taskId === "shared-work" ? null : "shared-work",
                    workKind: null,
                    riskTier: null,
                    urgency: null,
                    verticalId: "software",
                    presetId: "standard-task",
                    profileId: "baseline",
                    moduleKey: null,
                    slug: taskId,
                    surfaces: [],
                    fromLegacyId: null,
                    ...task.metadata,
                  },
                },
              },
            } as TaskEventV1;
          const plan = taskLifecycleWritePlan(event);
          eventStore.append({ event, plan, blobs: [] });
          projection.apply(event, plan);
        }
      };
      addTask("shared-work", "Defect fixes", alice, 1);
      addTask("alice-execution", "Alice running implementation", alice, 2);
      addTask("bob-completed", "Bob completed delivery", bob, 6);
      addTask("bob-handoff", "Handed off to Alice", bob, 2, true);

      const pin = compileEntityPinEvent({
        entityRef: "task/shared-work",
        pinned: true,
        actor: { principal: { personId: alice }, executor: null },
        source: "local",
        workspaceRevision: ++revision,
        opId: "shared-work-pin",
        eventId: "shared-work-pin-event",
        occurredAt: "2026-08-11T00:06:00.000Z",
      });
      eventStore.append(pin);
      projection.apply(pin.event, pin.plan);
      const assertMemberView = () => {
        const scope = { scopePersonId: bob, filterNodeId: "edge-bob" },
          index = workIndexFromProjection(projection, scope),
          briefs = workBriefsFromProjection({
            ...scope,
            projection,
            now: () => new Date("2026-08-12T00:00:00.000Z"),
          }).briefs;
        assert.equal(workIndexFromProjection(projection).works[0]?.counts.executing, 2);
        assert.ok(index.works[0]?.memberTaskIds.includes("bob-handoff"), "creator sees the shared Work");
        const combined = workIndexFromProjection(projection, { scopePersonId: alice, filterNodeId: "edge-bob" });
        assert.deepEqual(combined.works, [], "Alice's node-less handoff cannot inherit Bob's node");
        const active = projection.readTaskIndex({ taskIds: ["bob-handoff"], withAttribution: true }).rows[0]!;
        assert.equal(active.activeOrLatestPersonId, alice);
        assert.equal(active.activeOrLatestNodeId, null);
        assert.ok(active.originActivityAt);
        assert.ok(active.activeOrLatestActivityAt);
        const listed = projection.list({ taskIds: ["bob-handoff"] }).rows[0]!;
        assert.equal(listed.activeOrLatestPersonId, alice);
        assert.equal(Object.hasOwn(listed, "originActivityAt"), false);
        assert.equal(Object.hasOwn(listed, "activeOrLatestActivityAt"), false);
        assert.equal(
          workspaceScopeFromProjection(projection, { rootTaskId: "shared-work", ...scope }).counts.executing,
          0,
        );
        assert.deepEqual(
          index.works.map((work) => [work.taskId, work.counts.executing, work.counts.done]),
          [["shared-work", 0, 1]],
        );
        assert.deepEqual(briefs[0]?.sentenceParts, [{ kind: "delivered", title: "Bob completed delivery" }]);
        assert.doesNotMatch(JSON.stringify(briefs), /Alice running implementation|Handed off to Alice/u);
        assert.deepEqual(readPersonalPins(projection, { viewerPersonId: bob }), []);
        assert.equal(
          readPersonalPins(projection, { viewerPersonId: bob, scopePersonId: alice })[0]?.entityRef,
          "task/shared-work",
        );
      };
      assertMemberView();
      assert.equal(projection.rebuild().watermark, revision);
      assertMemberView();

      const actor = { principal: { personId: alice }, executor: null },
        source = { kind: "node", nodeId: "edge-bob" } as const,
        taskIds = ["bob-question", "bob-cancelled-question"],
        now = () => new Date("2026-08-12T00:00:00.000Z");
      for (const [index, taskId] of taskIds.entries()) {
        addTask(taskId, index === 0 ? "Confirm Work rollout" : "Retired question source", bob, 1);
        const { strength: _strength, ...record } = relation({
          source: `task/${taskId}`,
          target: `person/${bob}`,
          type: "awaits",
        });
        const edge = compileRelationCreatedEvent({
          record: {
            ...record,
            targetObservedVersion: `keycloak-user:${bob}:fixture-bob`,
            rationale: "consent: Is rollout ready?",
          },
          actor,
          source,
          workspaceRevision: ++revision,
          occurredAt: "2026-08-11T00:06:00.000Z",
          opId: `work-ask-${taskId}`,
        });
        const plan = relationEventWritePlan(edge);
        eventStore.append({ event: edge, plan, blobs: [] });
        projection.apply(edge, plan);
      }
      const cancelledId = taskIds[1]!,
        snapshot = projection.read(cancelledId).snapshot,
        { event: cancelled } = applyTransition(
          snapshot,
          {
            ...normalizeTaskLifecycleCommand(
              { workspaceId: "member-work", actor, source, expectedRevision: snapshot.revision },
              { type: "TransitionTask", taskId: cancelledId, status: "cancelled", reason: "Withdrawn question" },
            ),
            workspaceRevision: ++revision,
            eventId: "cancelled-work-ask",
            occurredAt: "2026-08-11T00:07:00.000Z",
          },
          {},
        );
      const cancelPlan = taskLifecycleWritePlan(cancelled);
      eventStore.append({ event: cancelled, plan: cancelPlan, blobs: [] });
      projection.apply(cancelled, cancelPlan);

      const assertAgendaHandoff = () => {
        const scope = { scopePersonId: bob, filterNodeId: "edge-bob" },
          agenda = readAgendaAwaitsPage(projection, { ...scope, viewerPersonId: alice, limit: 1 }),
          briefs = workBriefsFromProjection({ ...scope, projection, principalId: alice, now }).briefs;
        assert.deepEqual(
          agenda.awaitingYou.map(({ sourceRef, question }) => [sourceRef, question]),
          [["task/bob-question", "Is rollout ready?"]],
        );
        assert.deepEqual(briefs[0]?.asks, agenda.awaitingYou);
        const allBriefs = workBriefsFromProjection({ projection, viewerPersonId: bob, now }).briefs;
        assert.deepEqual(allBriefs[0]?.asks, agenda.awaitingYou);
        assert.equal(allBriefs[0]?.taskId, "shared-work");
        assert.ok(allBriefs[0]?.openTasks.some(({ taskId }) => taskId === "alice-execution"));
        assert.equal(briefs[0]?.bucket, "waiting");
        assert.deepEqual(
          readAgendaAwaitsPage(projection, { ...scope, viewerPersonId: alice, filterNodeId: "center" }).awaitingYou,
          [],
        );
      };
      assertAgendaHandoff();
      assert.equal(projection.rebuild().watermark, revision);
      assertAgendaHandoff();
      projection.close();
    });
  });

  test("SQLite collaborator queries read persisted decisions, question pages and historical dispatch billing", async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const repoId = "collaborator-ledger";
      const eventStore = makeTaskEventStore({ rootDir, repoId });
      const revisions = await appendCollaboratorLedger(
        (bundle) => {
          eventStore.append(bundle);
        },
        () => (eventStore.readHead()?.revision ?? 0) + 1,
      );
      await eventStore.drain();

      // Persist bytes from the older runtime-session writer and then open the ledger cold.
      const db = new DatabaseSync(sqliteLedgerPath(rootDir, 3));
      try {
        const row = db.prepare("SELECT event_json FROM event WHERE revision=?");
        const write = db.prepare("UPDATE event SET event_json=?,digest=? WHERE revision=?");
        for (const revision of revisions) {
          const body = String(row.get(revision)?.event_json);
          const bytes = historicalBillingDispatchBytes(body, true);
          write.run(bytes, `sha256:${sha256Text(bytes)}`, revision);
        }
      } finally {
        db.close();
      }

      const reader = makeTaskEventReader({ rootDir, repoId, generation: 3 });
      try {
        for (const cold of [true, false]) {
          const projection = makeTaskProjection({ rootDir, eventStore: reader });
          try {
            if (cold) assert.equal(projection.rebuild().watermark, reader.readHead()?.revision);
            assertCollaboratorLedger(projection);
          } finally {
            projection.close();
          }
        }
      } finally {
        await reader.drain();
      }
    });
  });
});
