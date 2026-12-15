// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  authorizationPort,
  consentedApprovedReviewForExecution,
  currentActionEnvelopeVersion,
  isIndependentFrom,
  normalizeTaskLifecycleCommand,
  submissionDigest,
  type FactEventDraftV1,
  type DecisionEventDraftV1,
  deriveRelationId,
} from "@harness-anything/kernel";
import {
  openSqliteEventStore,
  closeSqliteEventStoresUnder,
  makeTaskEventStore as __s1_makeTaskEventStore,
  makeTaskProjection as __s1_makeTaskProjection,
  makeTaskEventStore as __s3_makeTaskEventStore,
  makeTaskProjection as __s3_makeTaskProjection,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { makeTaskEventStore, makeTaskProjection } from "../../storage/test/store/task-lifecycle-runtime.ts";
import { commitSha, lifecycleHarness, owner, reviewer } from "./task-lifecycle-test-harness.ts";
import { makeFactService, makeDecisionService } from "../src/index.ts";
import {
  actor,
  code,
  compile,
  factBacklog,
  factEvent,
  git,
  memoryFactStore,
  recordFact,
  withFixture,
  compileDecision,
  decisionAt,
  decisionEvent,
  recordDecision,
  relationRecord,
  withDecisionFixture,
  bundle,
} from "./fact-event-service.fixtures.ts";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { realizedDecisionBody } from "../../../tools/fixtures/task-plan.mjs";

describe("execution-lifecycle-integrity.integration.test.ts", () => {
  const actor = { principal: { personId: "person-1" }, executor: { kind: "agent" as const, id: "codex" } };
  const otherActor = { principal: { personId: "person-2" }, executor: { kind: "agent" as const, id: "reviewer" } };

  test("claim releases its CAS reservation after response loss and converges from the accepted SQLite cut", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      harness.kill("after_store_commit");
      await assert.rejects(harness.start("execution-failed", "op-start-failed"), /killpoint:after_store_commit/u);
      assert.equal(harness.projection.currentLease("task-1")?.phase, "released");
      assert.equal(harness.eventStore.read().events.length, 2);
      const reopened = openSqliteEventStore({ repoId: "test-repo", rootInput: harness.rootDir, readOnly: true });
      try {
        assert.equal(
          reopened.readCommandOutcome(harness.eventStore.read().events.at(-1)!.opId)?.status,
          "accepted_durable",
        );
      } finally {
        reopened.close();
      }
      harness.projection.catchUp();
      const converged = await harness.service.read("task-1");
      assert.equal(converged.status, "ready");
      assert.equal(converged.snapshot.executions[0]?.state, "active");
      assert.equal(converged.snapshot.lease?.phase, "held");
    } finally {
      await harness.cleanup();
    }
  });

  test("a claim the lifecycle contract rejects leaves the previous lease untouched instead of an orphan reservation", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1", "op-start-1", "2026-08-11T00:02:00.000Z");
      harness.projection.catchUp();
      // The lease has lapsed by the time the second claim occurs (00:03), so the reservation CAS admits it,
      // but the round still owns an active execution, so the transition rejects the command.
      await assert.rejects(harness.start("execution-2", "op-start-2"), /StartExecution requires a new execution/u);
      const lease = harness.projection.currentLease("task-1", "2026-08-11T00:04:00.000Z");
      assert.equal(lease?.executionId, "execution-1");
      assert.equal(lease?.phase, "orphaned");
      assert.equal(lease?.version, 1);
    } finally {
      await harness.cleanup();
    }
  });

  test("claim interrupted before the SQLite outcome rolls back the event and releases its CAS reservation", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      harness.kill("after_event_write");
      await assert.rejects(harness.start("execution-failed", "op-start-failed"), /killpoint:after_event_write/u);
      assert.equal(harness.eventStore.read().events.length, 1);
      const reopened = openSqliteEventStore({ repoId: "test-repo", rootInput: harness.rootDir, readOnly: true });
      try {
        assert.equal(reopened.outcomes().length, 1);
      } finally {
        reopened.close();
      }
      assert.equal(harness.projection.currentLease("task-1")?.phase, "released");
      harness.projection.catchUp();
      assert.deepEqual((await harness.service.read("task-1")).snapshot.executions, []);
      assert.equal((await harness.start("execution-failed", "op-start-failed")).outcome, "applied");
    } finally {
      await harness.cleanup();
    }
  });

  test("G29 submit publishes only its frozen targets while preserving unrelated bytes", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      mkdirSync(path.join(harness.rootDir, "harness"), { recursive: true });
      const sentinel = path.join(harness.rootDir, "harness/unrelated.bin");
      writeFileSync(sentinel, Buffer.from([0, 1, 2, 255]));
      const before = readFileSync(sentinel);

      harness.kill("after_store_commit");
      await assert.rejects(harness.submit("execution-1", "op-submit-interrupted"), /killpoint:after_store_commit/u);
      const reopened = openSqliteEventStore({ repoId: "test-repo", rootInput: harness.rootDir, readOnly: true });
      try {
        assert.equal(
          reopened.readCommandOutcome(harness.eventStore.read().events.at(-1)!.opId)?.status,
          "accepted_durable",
        );
      } finally {
        reopened.close();
      }
      harness.projection.catchUp();

      const read = await harness.service.read("task-1");
      assert.equal(read.snapshot.executions[0]?.state, "submitted");
      assert.equal(read.snapshot.task?.status, "in_review");
      assert.equal(read.snapshot.task?.currentNode, "review");
      assert.deepEqual(
        read.snapshot.edgesTaken.map((edge) => edge.on),
        ["submitted"],
      );
      assert.equal(read.snapshot.lease, null);
      assert.deepEqual(readFileSync(sentinel), before);
    } finally {
      await harness.cleanup();
    }
  });

  test("a submission amendment supersedes the bad packet and pins the corrected cut", async () => {
    const harness = lifecycleHarness(),
      badCommitSha = "b".repeat(40);
    try {
      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1", "op-submit-bad", "wrong cut", badCommitSha);

      const amended = await harness.amend("execution-1", "op-submit-amend", "corrected cut");
      assert.equal(amended.outcome, "applied");
      assert.equal(amended.snapshot.executions[0]?.submission?.commitSha, "a".repeat(40));

      const submissions = harness.eventStore.read().events.filter((event) => event.type === "execution_submitted");
      assert.equal(submissions.length, 2);
      assert.equal(submissions[0]?.payload.execution.submission?.commitSha, badCommitSha);
      if (submissions[0]?.type !== "execution_submitted" || !submissions[0].payload.execution.submission)
        throw new Error("initial submission event missing");
      assert.equal(
        submissions[1]?.payload.supersedesSubmissionId,
        `submission:${submissionDigest(submissions[0].payload.execution.submission)}`,
      );

      // The lifecycle snapshot no longer carries a code/doc witness slot at all: there is nothing
      // for a later reconcile to write, and no retired command survives in the service vocabulary.
      assert.equal(Object.hasOwn(amended.snapshot, "codeDocWitnesses"), false);
    } finally {
      await harness.cleanup();
    }
  });

  test("an amendment requires a Review of the new submission before consent and completion", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1", "op-submit-original", "original claim");
      await harness.review("execution-1", "acceptance", "approved", "op-review-original");
      await harness.consent("execution-1", "op-consent-original");

      const amended = await harness.amend("execution-1", "op-submit-amend", "corrected claim");
      const execution = amended.snapshot.executions[0];
      if (execution?.schema !== "execution/v1") throw new Error("native execution missing");
      assert.equal(
        consentedApprovedReviewForExecution(amended.snapshot.reviews, amended.snapshot.consents, {
          ...execution,
          submittedAt: amended.snapshot.consents[0]!.consentedAt,
        }),
        undefined,
        "the old consent stays stale even when the amendment shares its millisecond",
      );
      await assert.rejects(harness.complete("execution-1", "op-complete-stale"), /consent-selected approved Review/u);

      await assert.rejects(harness.consent("execution-1", "op-consent-amended", "review-op-review-original"));
      await assert.rejects(
        harness.complete("execution-1", "op-complete-stale-again"),
        /consent-selected approved Review/u,
      );
      await harness.review("execution-1", "acceptance", "approved", "op-review-amended");
      await harness.consent("execution-1", "op-consent-current", "review-op-review-amended");
      const consented = (await harness.service.read("task-1")).snapshot.consents.at(-1);
      assert.equal(consented?.submissionDigest, submissionDigest(execution.submission!));
      const completed = await harness.complete("execution-1", "op-complete-amended");
      assert.equal(completed.outcome, "applied");
      assert.equal(completed.snapshot.task?.status, "done");

      await assert.rejects(harness.amend("execution-1", "op-amend-completed"), /current submitted execution/u);
      await assert.rejects(harness.amend("execution-other", "op-amend-other"), /current submitted execution/u);
    } finally {
      await harness.cleanup();
    }
  });

  test("a changes_requested verdict below the budget reopens the round instead of blocking completion", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1");
      await harness.review("execution-1", "acceptance", "approved", "op-review-approved");
      await harness.consent("execution-1", "op-consent-approved", "review-op-review-approved");
      // dec_E369B861 CH3: below the rework budget the adverse verdict itself reopens the
      // implementation round in the same write — no owner disposition lane opens for it.
      await harness.review("execution-1", "correctness", "changes_requested", "op-review-late");
      const snapshot = (await harness.service.read("task-1")).snapshot;
      assert.equal(snapshot.reviews.at(-1)?.verdict, "changes_requested");
      assert.equal(snapshot.task?.status, "active");
      assert.equal(snapshot.task?.currentNode, "implementation");
      assert.equal(snapshot.task?.iteration, 1);
      await assert.rejects(
        harness.complete("execution-1", "op-complete-late"),
        /current submitted execution|consent-selected approved/u,
      );
    } finally {
      await harness.cleanup();
    }
  });

  test("submit interrupted before the SQLite outcome preserves the active execution and held lease", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      harness.kill("after_event_write");
      await assert.rejects(harness.submit("execution-1", "op-submit-failed"), /killpoint:after_event_write/u);
      assert.equal(harness.eventStore.read().events.length, 2);
      const reopened = openSqliteEventStore({ repoId: "test-repo", rootInput: harness.rootDir, readOnly: true });
      try {
        assert.equal(reopened.outcomes().length, 2);
      } finally {
        reopened.close();
      }
      harness.projection.catchUp();
      const read = await harness.service.read("task-1");
      assert.equal(read.snapshot.executions[0]?.state, "active");
      assert.equal(read.snapshot.task?.currentNode, "implementation");
      assert.equal(read.snapshot.lease?.phase, "held");
      assert.deepEqual(read.snapshot.edgesTaken, []);
      assert.equal((await harness.submit("execution-1", "op-submit-failed")).outcome, "applied");
    } finally {
      await harness.cleanup();
    }
  });

  test("concurrent submits from one snapshot accept one payload and reject the other revision", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      const results = await Promise.allSettled([
        harness.submit("execution-1", "op-submit-a", "payload a"),
        harness.submit("execution-1", "op-submit-b", "payload b"),
      ]);

      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
      assert.equal(results.filter((result) => result.status === "rejected").length, 1);
      const events = harness.eventStore.read().events;
      assert.equal(events.length, 3);
      assert.equal(events[2]?.type, "execution_submitted");
      assert.equal((await harness.service.read("task-1")).snapshot.executions[0]?.state, "submitted");
    } finally {
      await harness.cleanup();
    }
  });

  test("an authored submit with failed projection reports pending until explicit catch-up converges it", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      harness.failNextProjection();
      const receipt = await harness.submit("execution-1");

      assert.equal(receipt.outcome, "pending");
      assert.equal(harness.eventStore.read().events.at(-1)?.type, "execution_submitted");
      harness.projection.catchUp();
      const recovered = await harness.service.read("task-1");
      assert.equal(recovered.status, "ready");
      assert.equal(recovered.snapshot.executions[0]?.state, "submitted");
    } finally {
      await harness.cleanup();
    }
  });

  test("approval retry reuses Review identity and ignores transport-only metadata", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1");
      const submitted = (await harness.service.read("task-1")).snapshot.executions[0]!.submission!;
      const command = {
        ...normalizeTaskLifecycleCommand(
          { workspaceId: harness.rootDir, actor: reviewer, source: "local", expectedRevision: 3 },
          {
            type: "RecordReview" as const,
            taskId: "task-1",
            executionId: "execution-1",
            reviewId: "review-ae",
            verdict: "approved" as const,
            reason: "approved",
            evidenceChecked: [],
            commitSha,
            iteration: 0,
            contentDigest: `sha256:${"b".repeat(64)}` as const,
            submissionDigest: submissionDigest(submitted),
            findings: [],
            resolutions: [],
          },
        ),
        eventId: "event-review-ae",
        workspaceRevision: 4,
        occurredAt: "2026-08-11T00:04:00.000Z",
        transport: { attempt: 1 },
      };
      const proof = {
        actorBinding: reviewer,
        capability: "execution-review@v1" as const,
        capabilityRef: "cap-ae",
        reworkBudget: 3,
      };
      const first = await harness.service.execute(command, proof);
      const second = await harness.service.execute({ ...command, transport: { attempt: 2 } }, proof);

      assert.equal(first.event?.type, "review_recorded");
      assert.equal(second.event?.eventId, first.event?.eventId);
      assert.equal(harness.eventStore.read().events.length, 4);
      assert.equal(second.snapshot.reviews[0]?.reviewId, "review-ae");
    } finally {
      await harness.cleanup();
    }
  });

  test("idempotent retry rejects source, workspace, expectedRevision, digest drift, and opId drift", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1");
      const submitted = (await harness.service.read("task-1")).snapshot.executions[0]!.submission!;
      const command = {
        ...normalizeTaskLifecycleCommand(
          { workspaceId: harness.rootDir, actor: reviewer, source: "local", expectedRevision: 3 },
          {
            type: "RecordReview" as const,
            taskId: "task-1",
            executionId: "execution-1",
            reviewId: "review-drift",
            verdict: "approved" as const,
            reason: "approved",
            evidenceChecked: [],
            commitSha,
            iteration: 0,
            contentDigest: `sha256:${"b".repeat(64)}` as const,
            submissionDigest: submissionDigest(submitted),
            findings: [],
            resolutions: [],
          },
        ),
        eventId: "event-review-drift",
        workspaceRevision: 4,
        occurredAt: "2026-08-11T00:04:00.000Z",
      };
      const proof = {
        actorBinding: reviewer,
        capability: "execution-review@v1" as const,
        capabilityRef: "cap-drift",
        reworkBudget: 3,
      };
      await harness.service.execute(command, proof);
      const drifts = [
        { source: "remote_direct" as const },
        { workspaceId: `${harness.rootDir}-other` },
        { expectedRevision: 2 },
        { commandDigest: `sha256:${"0".repeat(64)}` as const },
        { opId: `op_${"f".repeat(64)}` },
      ];
      for (const drift of drifts) {
        await assert.rejects(() => harness.service.execute({ ...command, ...drift }, proof));
      }
      assert.equal(harness.eventStore.read().events.length, 4);
    } finally {
      await harness.cleanup();
    }
  });

  test("changes_requested records Review, return edge, Execution closure, and Task reactivation together", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      await harness.submit("execution-1");
      const before = (await harness.service.read("task-1")).snapshot;
      harness.kill("after_event_write");
      harness.projection.catchUp();
      assert.deepEqual((await harness.service.read("task-1")).snapshot, before);
      assert.equal(harness.eventStore.read().revision, 3);
      harness.kill("after_store_commit");
      await assert.rejects(
        harness.review("execution-1", "anti_entropy", "changes_requested"),
        /killpoint:after_store_commit/u,
      );
      assert.equal(harness.eventStore.read().revision, 4);
      harness.projection.catchUp();
      const snapshot = (await harness.service.read("task-1")).snapshot;
      // The changes_requested verdict reopens the rework round in the same committed write; no
      // separate owner return order exists to crash between (dec_E369B861 CH3).
      assert.equal(snapshot.reviews.at(-1)?.verdict, "changes_requested");
      assert.equal(snapshot.executions[0]?.state, "changes_requested");
      assert.equal(snapshot.task?.status, "active");
      assert.equal(snapshot.task?.currentNode, "implementation");
      assert.equal(snapshot.task?.iteration, 1);
      assert.equal(snapshot.lease, null);
    } finally {
      await harness.cleanup();
    }
  });

  test("lease CAS permits only the current holder and version to renew and release", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-lease-"));
    try {
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Lease Test");
      git(rootDir, "config", "user.email", "lease-test@example.invalid");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
      const projection = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventStore({ repoId: "test-repo", rootDir }),
        now: () => "2026-08-11T00:30:00.000Z",
      });
      const reservation = projection.reserveLease(
        {
          schema: "lease/v1",
          taskId: "task-1",
          executionId: "execution-1",
          actor,
          source: "local",
          phase: "reserving",
          expiresAt: "2026-08-11T01:00:00.000Z",
          ttlMs: 1_800_000,
          version: 0,
        },
        "2026-08-11T00:00:00.000Z",
      );
      const active = projection.activateLease(reservation);

      assert.equal(active.phase, "held");
      assert.throws(
        () => projection.reserveLease({ ...reservation, executionId: "execution-2" }, "2026-08-11T00:00:00.000Z"),
        /conflict/u,
      );
      assert.throws(
        () => projection.renewLease({ ...active, actor: otherActor }, "2026-08-11T02:00:00.000Z"),
        /stale/u,
      );
      const renewed = projection.renewLease(active, "2026-08-11T02:00:00.000Z");
      assert.throws(() => projection.releaseLease(active), /stale/u);
      assert.equal(projection.releaseLease(renewed).phase, "released");
      assert.equal(projection.currentLease("task-1")?.phase, "released");
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("renewed lease survives database rebuild", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      const active = harness.projection.currentLease("task-1");
      if (active === null) throw new Error("fixture requires active lease");

      const renewed = await harness.service.renewLease({
        taskId: "task-1",
        executionId: "execution-1",
        actor: owner,
        source: "local",
        expectedVersion: active.version,
        expiresAt: "2026-08-11T02:00:00.000Z",
        opId: "op-renew",
        eventId: "event-renew",
        workspaceRevision: 3,
        occurredAt: "2026-08-11T00:03:00.000Z",
      });

      assert.equal(renewed.version, active.version + 1);
      assert.equal(renewed.expiresAt, "2026-08-11T02:00:00.000Z");
      assert.equal(harness.eventStore.readEvent("op-renew")?.type, "lease_renewed");
    } finally {
      await harness.cleanup();
    }
  });

  test("event saga rejects a second executor and self-review, then completes on Review plus consent", async () => {
    const harness = lifecycleHarness();
    try {
      await harness.create();
      await harness.start("execution-1");
      await assert.rejects(harness.start("execution-2", "op-start-second"), /effective lease|active execution/iu);
      await harness.submit("execution-1");
      await assert.rejects(harness.complete("execution-1", "op-complete-early"), /approved|in_review/iu);

      const selfReview = authorizationPort.authorize(
        {
          version: currentActionEnvelopeVersion,
          actionId: "action-review-self",
          kind: "task-review-execution",
          target: "execution/execution-1",
          actor: owner,
          authorizationRef: "keycloak-policy@1",
          idempotencyKey: "review-self",
        },
        {
          decision: {
            policyRef: "keycloak-policy@1",
            actor: owner,
            subject: "execution/execution-1",
            bindingsUsed: [{ authority: "keycloak", scope: "task-review-execution" }],
            outcome: "allowed",
            reasonCodes: ["keycloak_allowed"],
            nextActions: [],
            evaluatedAtCut: "canonical:3",
          },
          evaluatedAtCut: "canonical:3",
        },
      );
      assert.equal(selfReview.outcome, "allowed");
      assert.equal(isIndependentFrom(owner, owner), false);

      await harness.review("execution-1", "anti_entropy", "approved");
      await harness.consent("execution-1");
      const completed = await harness.complete("execution-1");
      assert.equal(completed.outcome, "applied");
      assert.equal(completed.snapshot.task?.status, "done");
      assert.equal(completed.snapshot.executions[0]?.state, "accepted");
      assert.deepEqual(completed.snapshot.executions[0]?.submission?.outputs, []);
    } finally {
      await harness.cleanup();
    }
  });

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
});

describe("fact-event-service.test.ts", () => {
  const makeTaskEventStore = __s1_makeTaskEventStore;
  const makeTaskProjection = __s1_makeTaskProjection;

  test("recorded Fact is durable and immediately searchable through the canonical projection", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-fact-service-"));
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Fact Test");
      git(rootDir, "config", "user.email", "fact@example.invalid");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
      const store = makeTaskEventStore({ repoId: "fact-test", rootDir });
      projection = makeTaskProjection({ rootDir, eventStore: store });
      const service = makeFactService({ eventStore: store, projection });
      const draft: FactEventDraftV1 = {
        schema: "fact-event/v1",
        eventId: "event-fact-1",
        workspaceRevision: 1,
        opId: "op-fact-1",
        taskId: "task-fact",
        factId: "F-ABCDEFGH",
        type: "fact_recorded",
        actor,
        source: "local",
        occurredAt: "2026-08-13T00:00:00.000Z",
        payload: {
          statement: "SQLite FTS is the Fact read path.",
          evidenceSource: "integration test",
          observedAt: "2026-08-13T00:00:00.000Z",
          confidence: "high",
          domainTypes: ["architecture", "bug"],
          memoryClass: "semantic",
          memoryTags: ["pattern", "abstract_rule"],
          provenance: [
            {
              runtime: "codex",
              sessionId: "session-fact",
              transcriptReachability: "by_session_id",
              boundAt: "2026-08-13T00:00:00.000Z",
            },
            {
              runtime: "human",
              sessionId: "session-review",
              transcriptReachability: "by_session_id",
              boundAt: "2026-08-13T00:00:01.000Z",
            },
          ],
        },
      };

      const { domainTypes: _registeredDomainTypes, ...registrationPayload } = draft.payload;
      for (const [index, domainType] of ["architecture", "bug"].entries()) {
        service.record(
          compile(projection, {
            ...draft,
            eventId: `event-type-${index}`,
            opId: `op-type-${index}`,
            factId: index === 0 ? "F-TYPEARCH" : "F-TYPEBAGG",
            taskId: undefined,
            workspaceRevision: index + 1,
            payload: {
              ...registrationPayload,
              statement: `Registered ${domainType}`,
              registersDomainType: domainType,
            },
          }),
        );
      }
      const event = compile(projection, { ...draft, workspaceRevision: 3 }),
        recorded = service.record(event);
      assert.equal(recorded.fact.factId, "F-ABCDEFGH");
      assert.deepEqual(recorded.fact.domainTypes, ["architecture", "bug"]);
      assert.deepEqual(recorded.fact.memoryTags, event.event.payload.memoryTags);
      assert.deepEqual(recorded.fact.provenance, event.event.payload.provenance);
      assert.equal(store.readEvent(event.event.opId)?.schema, "fact-event/v1");
      assert.deepEqual(service.search({ query: "SQLite", taskId: "task-fact" }).facts, [recorded.fact]);
      const { domainTypes: _domainTypes, ...untypedPayload } = draft.payload,
        untyped = service.record(
          compile(projection, {
            ...draft,
            eventId: "event-fact-2",
            opId: "op-fact-2",
            factId: "F-BCDEFGHJ",
            workspaceRevision: 4,
            payload: { ...untypedPayload, statement: "Untyped observation" },
          }),
        );
      assert.equal(untyped.fact.domainTypes, undefined);
      assert.deepEqual(service.search({ domainType: "architecture" }).facts, [recorded.fact]);
      assert.throws(
        () =>
          service.record(
            compile(projection, {
              ...draft,
              eventId: "event-unregistered",
              opId: "op-unregistered",
              factId: "F-NREGTYPE",
              workspaceRevision: 5,
              payload: { ...draft.payload, domainTypes: ["architecture-design"] },
            }),
          ),
        (error: unknown) =>
          code(error) === "fact_type_unregistered" &&
          /Fact domain type architecture-design is not registered/u.test((error as Error).message),
      );
      const reclassified = service.record(
        compile(projection, {
          ...draft,
          eventId: "event-reclassify",
          opId: "op-reclassify",
          workspaceRevision: 5,
          type: "fact_reclassified",
          payload: {
            ...draft.payload,
            domainTypes: ["bug"],
            reclassificationRationale: "The observation now serves bug diagnosis only.",
          },
        }),
      );
      assert.deepEqual(reclassified.fact.domainTypes, ["bug"]);
      assert.deepEqual(service.search({ domainType: "architecture" }).facts, []);
      assert.deepEqual(service.search({ domainType: "bug" }).facts, [reclassified.fact]);
      assert.equal(store.readEvent("op-fact-1")?.type, "fact_recorded");
      assert.equal(store.readEvent("op-reclassify")?.type, "fact_reclassified");
      assert.equal(
        store.readEvent("op-reclassify")?.payload.reclassificationRationale,
        "The observation now serves bug diagnosis only.",
      );
      assert.throws(
        () =>
          service.record(
            compile(projection, {
              ...draft,
              eventId: "event-reclassify-mutated",
              opId: "op-reclassify-mutated",
              workspaceRevision: 6,
              type: "fact_reclassified",
              payload: {
                ...draft.payload,
                statement: "Mutated observation",
                domainTypes: ["bug"],
                reclassificationRationale: "Attempted content mutation.",
              },
            }),
          ),
        /reclassification changed observation data/u,
      );
    } finally {
      projection?.close();
      closeSqliteEventStoresUnder(rootDir);
      removeTempRepository(rootDir);
    }
  });

  test("Fact opId replay is byte-idempotent and conflicts on different bytes", () => {
    withFixture(({ service, projection }) => {
      const bundle = compile(projection, factEvent(1, "task-fact", "F-ABCDEFGH"));
      assert.deepEqual(service.record(bundle), service.record(bundle));
      assert.throws(
        () =>
          service.record(
            compile(projection, {
              ...bundle.event,
              payload: { ...bundle.event.payload, statement: "Different bytes" },
            }),
          ),
        (error: unknown) => code(error) === "op_conflict",
      );
    });
  });

  test("Fact identity is global and supersedes only a known live Fact", () => {
    withFixture(({ service, projection }) => {
      recordFact(service, projection, factEvent(1, "task-a", "F-ABCDEFGH"));
      recordFact(service, projection, factEvent(2, "task-b", "F-BCDEFGHJ"));
      const correction = recordFact(
        service,
        projection,
        factEvent(3, "task-a", "F-CDEFGHJK", {
          factRef: "fact/F-ABCDEFGH",
          rationale: "Corrects the original observation.",
        }),
      );
      assert.equal(service.show("F-ABCDEFGH").fact.state, "superseded_fact");
      assert.equal(correction.fact.state, "standing");
      assert.throws(
        () =>
          recordFact(
            service,
            projection,
            factEvent(4, "task-a", "F-DEFGHJKM", {
              factRef: "fact/F-ABCDEFGH",
              rationale: "Cannot retire twice.",
            }),
          ),
        (error: unknown) => code(error) === "relation_invalid",
      );
      assert.throws(
        () => recordFact(service, projection, factEvent(4, "task-a", "F-BCDEFGHJ")),
        (error: unknown) => code(error) === "invalid_transition",
      );
      const factsPath = "facts/F-CDEFGHJK.md",
        before = {
          facts: service.search({ taskId: "task-a" }).facts,
          document: projection.readDocument(factsPath).document,
        };
      projection.close();
      rmSync(projection.path, { force: true });
      projection.rebuild();
      assert.deepEqual(
        {
          facts: service.search({ taskId: "task-a" }).facts,
          document: projection.readDocument(factsPath).document,
        },
        before,
      );
    });
  });

  test("a superseding Fact can audit a dangling canonical Fact ref", () => {
    withFixture(({ service, projection }) => {
      const correction = recordFact(
        service,
        projection,
        factEvent(1, "task-a", "F-ABCDEFGH", {
          factRef: "fact/F-12345678",
          rationale: "The migration retained relations but omitted the referenced Fact entity.",
        }),
      );
      assert.equal(correction.fact.state, "standing");
      assert.deepEqual(
        projection
          .readFactGraph()
          .edges.filter((edge) => edge.relationType === "supersedes-fact")
          .map((edge) => [edge.sourceRef, edge.targetRef, edge.state]),
        [["fact/F-ABCDEFGH", "fact/F-12345678", "active"]],
      );
    });
  });

  test("Fact search serves its cut until explicit catch-up projects an L1-only correction", () => {
    withFixture(({ store, projection, service }) => {
      const original = compile(projection, factEvent(1, "task-fact", "F-ABCDEFGH"));
      store.append(original);
      projection.apply(original.event, original.plan);
      const correction = compile(
        projection,
        factEvent(2, "task-fact", "F-BCDEFGHJ", {
          factRef: "fact/F-ABCDEFGH",
          rationale: "New observation.",
        }),
      );
      store.append(correction);
      const pending = service.search({ query: "Fact", taskId: "task-fact" });
      assert.equal(pending.status, "pending");
      assert.equal(pending.watermark, 1);
      projection.catchUp();
      const search = service.search({ query: "Fact", taskId: "task-fact" });
      assert.equal(search.status, "ready");
      assert.equal(search.watermark, 2);
      assert.equal(service.show("F-ABCDEFGH").fact.state, "superseded_fact");
      assert.deepEqual(
        projection
          .readFactGraph()
          .edges.filter((edge) => edge.relationType === "supersedes-fact")
          .map((edge) => [edge.sourceRef, edge.targetRef, edge.state]),
        [["fact/F-BCDEFGHJ", "fact/F-ABCDEFGH", "active"]],
      );
    });
  });

  test("Fact admission never appends against a projection more than one catch-up round behind", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-fact-backlog-"));
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      const backlog = factBacklog(4097, "task-backlog");
      const store = memoryFactStore(backlog);
      projection = makeTaskProjection({ rootDir, eventStore: store });
      const service = makeFactService({ eventStore: store, projection });
      const collision = factEvent(4098, "task-backlog", "F-00000065"),
        first = projection.searchFacts({ taskId: "task-backlog" });
      assert.equal(first.status, "pending");
      assert.equal(store.readHead()?.revision, 4097, "pending admission must not append");
      assert.throws(
        () => service.show("F-00000065"),
        (error: unknown) => code(error) === "entity_not_found",
      );
      assert.throws(
        () => service.record(compile(projection, collision)),
        (error: unknown) => code(error) === "content_not_ready",
      );
      assert.equal(store.readHead()?.revision, 4097, "one bounded admission round must not append");
      assert.throws(
        () => service.record(compile(projection, collision)),
        (error: unknown) => code(error) === "invalid_transition",
      );
      assert.equal(store.readHead()?.revision, 4097, "collision must be found before append");
    } finally {
      projection?.close();
      removeTempRepository(rootDir);
    }
  });
});

describe("fact-event-service-decision-lifecycle.test.ts", () => {
  test("Decision transition matrix, transport arbiter, claims, historical relation retirement, and replay are canonical", () => {
    withDecisionFixture(({ service, projection, store }) => {
      const proposed = compileDecision(projection, decisionEvent(1, "decision_proposed")),
        first = service.record(proposed);
      assert.deepEqual(first, service.record(proposed));
      assert.equal(first.path, "decisions/decision-dec_FIXTURE/decision.md");
      assert.equal(first.documentSha256, proposed.event.payload.decisionDocumentClaim.sha256);
      assert.equal(Buffer.from(store.readContentBlob(first.documentSha256)!).toString("utf8"), proposed.body);
      assert.equal(projection.readDocument(first.path).document?.workspaceRevision, first.revision);
      const selfJudgment = authorizationPort.authorize(
        {
          version: currentActionEnvelopeVersion,
          actionId: "action-decision-self-judgment",
          kind: "decision-accept",
          target: "decision/dec_FIXTURE",
          actor,
          authorizationRef: "keycloak-policy@1",
          idempotencyKey: "decision-self-judgment",
        },
        {
          decision: {
            policyRef: "keycloak-policy@1",
            actor,
            subject: "decision/dec_FIXTURE",
            bindingsUsed: [{ authority: "keycloak", scope: "decision-accept" }],
            outcome: "allowed",
            reasonCodes: [],
            nextActions: [],
            evaluatedAtCut: "canonical:1",
          },
          evaluatedAtCut: "canonical:1",
        },
      );
      assert.equal(selfJudgment.outcome, "allowed");
      assert.equal(isIndependentFrom(actor, actor), false);
      const accepted = recordDecision(service, projection, decisionEvent(2, "decision_accepted"));
      assert.equal(accepted.decision.state, "in_effect");
      assert.deepEqual(
        accepted.decision.judgmentConsents.map(({ action, targetState, actor: consentActor, source }) => ({
          action,
          targetState,
          actor: consentActor,
          source,
        })),
        [
          {
            action: "accept",
            targetState: "in_effect",
            actor: { principal: { personId: "person-arbiter" }, executor: null },
            source: "local",
          },
        ],
      );
      recordDecision(service, projection, decisionEvent(3, "decision_claim_declared"));
      recordDecision(service, projection, decisionEvent(4, "decision_claim_fulfillment_declared"));
      assert.deepEqual(projection.readDecisionGraph().decisionAnchors[0]?.anchorRefs, [
        "decision/dec_FIXTURE",
        "decision/dec_FIXTURE/C1",
        "decision/dec_FIXTURE/CH1",
        "decision/dec_FIXTURE/RJ1",
      ]);
      const relation = relationRecord("decision/dec_FIXTURE/C1", "decision/dec_FIXTURE/CH1", "supports"),
        relationId = relation.relation_id;
      recordDecision(service, projection, decisionEvent(5, "decision_related", undefined, relation));
      recordDecision(service, projection, decisionEvent(6, "decision_relation_retired", undefined, relationId));
      const edge = projection.readDecisionGraph().edges[0]!;
      assert.equal(edge.state, "retired");
      assert.equal(store.readHead()?.revision, 6);
      assert.equal(
        recordDecision(service, projection, decisionEvent(7, "decision_retired")).decision.state,
        "outcome_retired",
      );
      assert.throws(
        () => recordDecision(service, projection, decisionEvent(8, "decision_deferred")),
        (error: unknown) => code(error) === "invalid_transition",
      );
      const path = "decisions/decision-dec_FIXTURE/decision.md",
        before = {
          decision: service.show("dec_FIXTURE").decision,
          graph: projection.readDecisionGraph(),
          document: projection.readDocument(path).document,
        };
      projection.close();
      rmSync(projection.path, { force: true });
      projection.rebuild();
      assert.deepEqual(
        {
          decision: service.show("dec_FIXTURE").decision,
          graph: projection.readDecisionGraph(),
          document: projection.readDocument(path).document,
        },
        before,
      );
    });
    for (const [terminal, state] of [
      ["decision_accepted", "in_effect"],
      ["decision_rejected", "rejected"],
      ["decision_deferred", "deferred"],
    ] as const)
      withDecisionFixture(({ service, projection }) => {
        recordDecision(service, projection, decisionEvent(1, "decision_proposed"));
        assert.throws(
          () =>
            recordDecision(service, projection, {
              ...decisionEvent(2, "decision_proposed"),
              eventId: "event-duplicate",
              opId: "op-duplicate",
            }),
          /base must agree/u,
        );
        assert.equal(recordDecision(service, projection, decisionEvent(2, terminal)).decision.state, state);
        for (const illegal of ["decision_accepted", "decision_rejected", "decision_deferred"] as const)
          assert.throws(
            () => recordDecision(service, projection, decisionEvent(3, illegal)),
            (error: unknown) => code(error) === "invalid_transition",
            `${state} -> ${illegal}`,
          );
        if (state === "in_effect") {
          assert.equal(
            recordDecision(service, projection, decisionEvent(3, "decision_retired")).decision.state,
            "outcome_retired",
          );
          assert.throws(
            () => recordDecision(service, projection, decisionEvent(4, "decision_retired")),
            (error: unknown) => code(error) === "invalid_transition",
          );
        } else
          assert.throws(
            () => recordDecision(service, projection, decisionEvent(3, "decision_retired")),
            (error: unknown) => code(error) === "invalid_transition",
            `${state} -> retired`,
          );
      });
  });

  test("Decision proposal publishes initial prose, claim fulfillment, and relation in one rebuildable revision", () => {
    withDecisionFixture(({ service, projection, store }) => {
      const relation = relationRecord("decision/dec_FIXTURE/C1", "decision/dec_FIXTURE/CH1", "supports"),
        proposal = decisionEvent(1, "decision_proposed") as Extract<
          DecisionEventDraftV1,
          { readonly type: "decision_proposed" }
        >,
        draft = {
          ...proposal,
          payload: {
            ...proposal.payload,
            body: "# Canonical Decision\n\n初始正文。\n",
            claims: [
              {
                id: "C1",
                text: "The initial packet is atomic.",
                loadBearing: true,
              },
            ],
            fulfillments: [{ claimId: "C1", mode: "evidenced" as const }],
            relations: [relation],
          },
        } as const;
      const result = recordDecision(service, projection, draft);
      assert.equal(store.readHead()?.revision, 1);
      assert.deepEqual(result.decision.claims, [
        {
          id: "C1",
          text: "The initial packet is atomic.",
          loadBearing: true,
          fulfillment: "evidenced",
        },
      ]);
      assert.equal(projection.readDecisionGraph().edges[0]?.relationId, relation.relation_id);
      assert.match(result.decision.body?.body ?? "", /# Canonical Decision\n\n初始正文。\n$/u);
      const before = {
        decision: result.decision,
        graph: projection.readDecisionGraph(),
        document: projection.readDocument(result.path).document,
      };
      projection.close();
      rmSync(projection.path, { force: true });
      projection.rebuild();
      assert.deepEqual(
        {
          decision: service.show("dec_FIXTURE").decision,
          graph: projection.readDecisionGraph(),
          document: projection.readDocument(result.path).document,
        },
        before,
      );
    });
  });

  test("Decision accept requires explicit evidence or judgment-only, while human CEO self-judgment remains valid", () => {
    withDecisionFixture(({ service, projection, store }) => {
      recordDecision(service, projection, decisionEvent(1, "decision_proposed"));
      const before = store.readHead()?.revision;
      assert.throws(
        () =>
          recordDecision(service, projection, {
            ...decisionEvent(2, "decision_accepted"),
            payload: {
              rationale: "Rationale is not evidence.",
              judgmentOnlyRationale: null,
            },
          }),
        (error: unknown) => {
          assert.equal(code(error), "invalid_transition");
          assert.match(
            String((error as Error).message),
            /claim fulfill[\s\S]*claim-to-evidence relation[\s\S]*--judgment-only/u,
          );
          return true;
        },
      );
      assert.equal(store.readHead()?.revision, before, "evidence-floor rejection is zero-write");
      recordDecision(service, projection, decisionEvent(2, "decision_claim_declared"));
      const evidence = relationRecord("decision/dec_FIXTURE/C1", "decision/dec_FIXTURE/CH1", "supports");
      recordDecision(service, projection, decisionEvent(3, "decision_related", undefined, evidence));
      assert.equal(
        recordDecision(service, projection, {
          ...decisionEvent(4, "decision_accepted"),
          payload: {
            rationale: "Claim evidence is present.",
            judgmentOnlyRationale: null,
          },
        }).decision.state,
        "in_effect",
      );
    });
    withDecisionFixture(({ service, projection }) => {
      const human = {
          principal: { personId: "person-ceo" },
          executor: null,
        } as const,
        proposal = decisionEvent(1, "decision_proposed") as Extract<
          DecisionEventDraftV1,
          { readonly type: "decision_proposed" }
        >;
      recordDecision(service, projection, decisionAt(1, "dec_FIXTURE", "decision_proposed", proposal.payload, human));
      const accepted = decisionEvent(2, "decision_accepted", human) as Extract<
        DecisionEventDraftV1,
        { readonly type: "decision_accepted" }
      >;
      assert.equal(recordDecision(service, projection, accepted).decision.arbiter?.principal.personId, "person-ceo");
    });
  });
});

describe("fact-event-service-decision-read-model.test.ts", () => {
  const makeTaskEventStore = __s3_makeTaskEventStore;
  const makeTaskProjection = __s3_makeTaskProjection;

  test("Decision list derives E selectors, orders them numerically, filters ranges, and rejects ambiguity", () => {
    withDecisionFixture(({ service, projection }) => {
      const proposed = decisionEvent(1, "decision_proposed");
      if (proposed.type !== "decision_proposed") throw new Error("proposal fixture missing");
      const ids = ["dec_NO_LEGACY", "dec_IMPORTED_E10_ALPHA", "dec_IMPORTED_E2_BETA", "dec_IMPORTED_E2_ALPHA"];
      ids.forEach((decisionId, index) =>
        recordDecision(
          service,
          projection,
          decisionAt(
            index + 1,
            decisionId,
            "decision_proposed",
            {
              ...proposed.payload,
              title: decisionId,
              appliesTo: {
                modules: [index % 2 ? "daemon" : "kernel"],
                productLines: [index === 1 ? "platform" : "core"],
              },
            },
            actor,
          ),
        ),
      );
      const listed = service.list({});
      assert.deepEqual(
        listed.decisions.map(({ decisionId, legacyId }) => [decisionId, legacyId]),
        [
          ["dec_IMPORTED_E2_ALPHA", "E2"],
          ["dec_IMPORTED_E2_BETA", "E2"],
          ["dec_IMPORTED_E10_ALPHA", "E10"],
          ["dec_NO_LEGACY", undefined],
        ],
      );
      assert.equal(
        listed.decisions.every(({ body }) => body === null),
        true,
      );
      assert.deepEqual(
        service.list({ legacyRange: { start: 3, end: 10 } }).decisions.map(({ decisionId }) => decisionId),
        ["dec_IMPORTED_E10_ALPHA"],
      );
      assert.deepEqual(
        service.list({ module: "daemon", productLine: "platform" }).decisions.map(({ decisionId }) => decisionId),
        ["dec_IMPORTED_E10_ALPHA"],
      );
      assert.equal(service.show("E10").decision.decisionId, "dec_IMPORTED_E10_ALPHA");
      assert.throws(
        () => service.show("E2"),
        (error: unknown) => code(error) === "ambiguous_selector",
      );
      assert.throws(
        () => service.show("E404"),
        (error: unknown) => code(error) === "entity_not_found",
      );
    });
  });

  test("Decision read serves its cut until explicit catch-up projects an L1-only proposal", () => {
    withDecisionFixture(({ store, projection, service }) => {
      const proposed = compileDecision(projection, decisionEvent(1, "decision_proposed"));
      store.append(proposed);
      const pending = service.list({ search: "Canonical" });
      assert.equal(pending.status, "pending");
      assert.deepEqual(pending.decisions, []);
      projection.catchUp();
      const listed = service.list({ search: "Canonical" });
      assert.equal(listed.status, "ready");
      assert.equal(listed.watermark, 1);
      assert.equal(listed.decisions[0]?.body, null);
      assert.equal(service.show("dec_FIXTURE").decision.body?.body, realizedDecisionBody("Canonical Decision"));
    });
  });

  test("Decision coverage replays all fulfillment modes, refutation, and exact task_completed basis", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-coverage-"));
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Coverage Test");
      git(rootDir, "config", "user.email", "coverage@example.invalid");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
      const store = makeTaskEventStore({ repoId: "coverage-test", rootDir });
      projection = makeTaskProjection({ rootDir, eventStore: store });
      for (const event of lifecycleFixture().events) {
        const compiled = bundle(event);
        store.append(compiled);
        projection.apply(event, compiled.plan);
      }
      const factService = makeFactService({ eventStore: store, projection }),
        decisionService = makeDecisionService({ eventStore: store, projection });
      recordFact(factService, projection, factEvent(7, "task-1", "F-ABCDEFGH"));
      recordFact(factService, projection, factEvent(8, "task-1", "F-BCDEFGHJ"));
      let revision = 9;
      const record = (
        decisionId: string,
        type: DecisionEventDraftV1["type"],
        payload: unknown,
        eventActor = type === "decision_proposed"
          ? actor
          : ({
              principal: { personId: "person-arbiter" },
              executor: null,
            } as const),
      ) => recordDecision(decisionService, projection, decisionAt(revision++, decisionId, type, payload, eventActor));
      const propose = (decisionId: string, decisionClass: "ordinary" | "standing_policy" = "ordinary") =>
        record(decisionId, "decision_proposed", {
          title: decisionId,
          question: `Should ${decisionId} hold?`,
          riskTier: "medium",
          urgency: "medium",
          vertical: "default",
          preset: "default",
          appliesTo: { modules: ["kernel"], productLines: [] },
          decisionClass,
          chosen: [{ id: "CH1", text: "Proceed" }],
          rejected: [{ id: "RJ1", text: "Stop", whyNot: "Evidence supports proceeding" }],
          body: realizedDecisionBody(decisionId),
          claims: [],
          fulfillments: [],
          relations: [],
          provenance: [
            {
              runtime: "codex",
              sessionId: "session-decision",
              transcriptReachability: "by_session_id",
              boundAt: "2026-08-13T00:00:00.000Z",
            },
          ],
        });
      const claim = (decisionId: string, mode: "evidenced" | "delivered" | "standing_policy") => {
        record(decisionId, "decision_claim_declared", {
          claimId: "C1",
          text: `${decisionId} is fulfilled`,
          loadBearing: true,
        });
        record(decisionId, "decision_claim_fulfillment_declared", {
          claimId: "C1",
          mode,
        });
      };
      const relate = (
        decisionId: string,
        source: string,
        target: string,
        type: "derives" | "evidenced-by" | "refuted-by",
      ) => {
        const identity = { source, target, type, direction: "directed" as const };
        record(decisionId, "decision_related", {
          relation: {
            relation_id: deriveRelationId(identity),
            ...identity,
            strength: "strong",
            origin: "declared",
            rationale: "Canonical coverage evidence",
            state: "active",
          },
        });
      };
      propose("dec_STANDING", "standing_policy");
      record("dec_STANDING", "decision_accepted", {
        rationale: "Independent acceptance",
        judgmentOnlyRationale: "Standing policy is a CEO judgment.",
      });
      claim("dec_STANDING", "standing_policy");
      propose("dec_DELIVERED");
      record("dec_DELIVERED", "decision_accepted", {
        rationale: "Independent acceptance",
        judgmentOnlyRationale: "Delivery is a CEO judgment.",
      });
      claim("dec_DELIVERED", "delivered");
      relate("dec_DELIVERED", "decision/dec_DELIVERED/C1", "task/task-1", "derives");
      propose("dec_EVIDENCED");
      record("dec_EVIDENCED", "decision_accepted", {
        rationale: "Independent acceptance",
        judgmentOnlyRationale: "Evidence semantics are covered separately.",
      });
      claim("dec_EVIDENCED", "evidenced");
      relate("dec_EVIDENCED", "decision/dec_EVIDENCED/C1", "fact/F-ABCDEFGH", "evidenced-by");
      relate("dec_EVIDENCED", "decision/dec_EVIDENCED/C1", "fact/F-BCDEFGHJ", "refuted-by");
      const reads = ["dec_STANDING", "dec_DELIVERED", "dec_EVIDENCED"].map((decisionId) =>
        decisionService.coverage(decisionId),
      );
      for (const read of reads) {
        assert.equal(read.status, "ready");
        assert.equal(read.watermark, revision - 1);
        assert.equal(read.coverageRows.length, 1, "each read returns only the requested decision's claim");
      }
      const byDecision = new Map(reads.flatMap((read) => read.coverageRows).map((row) => [row.decisionRef, row]));
      assert.equal(byDecision.get("decision/dec_STANDING")?.status, "covered");
      assert.equal(byDecision.get("decision/dec_STANDING")?.fulfillment, "standing_policy");
      assert.equal(
        byDecision.get("decision/dec_DELIVERED")?.status,
        "covered",
        "task_completed is the delivered truth source",
      );
      assert.equal(byDecision.get("decision/dec_DELIVERED")?.fulfillment, "delivered");
      assert.equal(byDecision.get("decision/dec_EVIDENCED")?.status, "uncovered");
      assert.deepEqual(byDecision.get("decision/dec_EVIDENCED")?.refutingFactRefs, ["fact/F-BCDEFGHJ"]);
      assert.equal(
        reads.every((read) => read.coverageRows.every((row) => row.basisRevision === read.watermark)),
        true,
      );
    } finally {
      projection?.close();
      closeSqliteEventStoresUnder(rootDir);
      removeTempRepository(rootDir);
    }
  });
});
