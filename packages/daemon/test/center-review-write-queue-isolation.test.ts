// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { bindWriterGenerationToken } from "@harness-anything/kernel";
import { createRepoCellApi } from "../src/daemon-host/repo-cell-api.ts";
import { failed } from "../src/daemon-host/repo-cell-settlement.ts";
import { reviewDispatchKey } from "../src/daemon-host/task-review-dispatch.ts";
import { writePortExternalObservation } from "../src/daemon-host/write-port-external-observation.ts";
import { readsAuthoredWorktree } from "../src/daemon-host/write-queue-external-reads.ts";
import type { RepoCellApiContext, RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";

provisionPolicyTestRepository("repository-center-review-isolation");

const now = "2026-12-02T01:47:05.000Z";
const taskId = "task-center-review-isolation";
const executionId = "exec-center-review-1";
const commitSha = "49066d0e58630b634da23046f4e66717c0b9b6de";

const localBinding: RepoCellBinding = withPolicyGroup(
  {
    actor: { principal: { personId: "person-center-owner" }, executor: null },
    source: "local",
    authorizationBindingMode: "declared",
  },
  "admin",
);

function makeCenterReviewContext(options: {
  readonly prepareWorktree: (payload: unknown, reviewedCommit?: string | null) => Promise<unknown>;
  readonly prepareProgress: (payload: unknown, worktree: unknown) => Promise<unknown>;
  readonly settlePendingMaterialization?: () => Promise<void>;
}) {
  let currentTail = Promise.resolve();
  let tailAssignments = 0;
  let taskStatus = "in_review";
  let iteration = 1;
  let submissionOpId = "op-submit-1";
  let materializedHead = 2;
  const activeWriter = { workspaceId: "repository-center-review-isolation", generation: 1, ownerId: "daemon" };
  const execution = {
    schema: "execution/v1" as const,
    taskId,
    iteration,
    executionId,
    state: "submitted" as const,
    submission: {
      commitSha: null as string | null,
      submittedAt: now,
      completionContract: { reviewer: { agentId: "reviewer" }, gates: [] },
      riskTierAssessment: {
        schema: "task-risk-tier-assessment/v1" as const,
        declaredTier: "medium" as const,
        effectiveTier: "medium" as const,
        deliveryBaseSha: null,
        deliveryHeadSha: null,
        matchedPathReviewers: [],
        reasons: [],
      },
    },
  };
  const spawned: unknown[] = [];
  const context = {
    mode: "local" as const,
    fleetRoster: null,
    input: { repoId: "repository-center-review-isolation" },
    rejected: (opId: string, code: string, nextAction = "") => ({
      outcome: "op_rejected",
      opId,
      code,
      nextAction,
    }),
    operationId: () => "op-center-review-spawn",
    failed,
    fatalCellError: () => false,
    errorOperationId: () => null,
    cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
    requiredCellText: (value: unknown) => String(value),
    dispatchRead: () => null,
    state: "attached" as const,
    attemptRecovery: async () => undefined,
    causeClass: null,
    latched: () => "latched",
    latchWith: () => undefined,
    queueDepth: 0,
    writeQueue: { waiting: [], nowMs: () => 0 },
    get tail() {
      return currentTail;
    },
    set tail(value: Promise<void>) {
      currentTail = value;
      tailAssignments += 1;
    },
    activeWriter,
    writerToken: bindWriterGenerationToken(activeWriter),
    activeWriterEpochFence: null,
    activeWriterEpochFenceDescriptor: null,
    withLayoutAdvisory: <T>(value: T) => value,
    withHumanSummary: <T>(value: T) => value,
    lastError: null,
    recoveryUncertain: false,
    recoveryProbe: { clear: () => undefined },
    replica: { kick: () => undefined },
    rootDir: process.cwd(),
    store: {
      readHead: () => ({ revision: 2 }),
      readBatch: () => ({ events: [], cursor: null, done: true }),
      materializationHealth: () => ({
        state: "ok" as const,
        pendingWalEvents: 0,
        lastCheckpointRevision: materializedHead,
        lastCheckpointAt: null,
      }),
      settlePendingMaterialization: options.settlePendingMaterialization ?? (async () => undefined),
      readCommandOutcome: (opId: string) =>
        opId === "op-concurrent-write" || opId === "op-spawn-review"
          ? {
              opId,
              status: "accepted_durable",
              firstRevision: 2,
              lastRevision: 2,
              memberOpIds: [opId],
              recordedAt: now,
            }
          : null,
      readEvent: (opId: string) =>
        opId === "op-concurrent-write" || opId === "op-spawn-review"
          ? { schema: "task-event/v1", type: "task_amended", opId, workspaceRevision: 2 }
          : null,
      publication: () => ({
        commitSha: null,
        cut: { repoId: "repository-center-review-isolation", revision: 2, headDigest: "sha256:fixture" },
      }),
      ledgerMetadata: () => ({
        repoId: "repository-center-review-isolation",
        generation: 1,
        revision: 2,
        storage: "sqlite",
      }),
      followerStatus: () => ({
        git: { status: "ok", cut: { revision: 2 }, commitSha: null },
        worktree: { status: "ok", cut: { revision: 2 }, conflicts: [] },
      }),
    },
    projection: {
      read: (candidateTaskId: string) => ({
        packagePath: candidateTaskId === taskId ? `tasks/${taskId}` : null,
        snapshot: {
          revision: 2,
          task: {
            taskId: candidateTaskId,
            iteration,
            status: taskStatus,
            completionGateIds: [],
            metadata: { verticalId: "software/coding" },
          },
          executions: [{ ...execution, iteration }],
          reviews: [],
          reviewResponses: [],
        },
      }),
      readTaskSubmissionOperation: () => submissionOpId,
      readLatestLeaseIntervalForExecution: () => ({
        holder: {
          taskId,
          executionId,
          actor: { principal: { personId: "person-edge" }, executor: null },
          source: { kind: "node" as const, nodeId: "edge-one" },
        },
      }),
      readRuntimeDispatchesByTaskExecution: () => [],
      readTaskAuthorizationMetadata: () => null,
      readTaskAuthorizationAncestry: () => [],
      readRuntimeDispatchByDispatchKey: () => null,
      readDispatchLifecycle: () => ({ dispatches: [] }),
      readCut: () => ({ status: "ready", watermark: 2, sourceRevision: 2 }),
      readDocument: () => ({ status: "ready", document: null, watermark: 2, sourceRevision: 2 }),
      readDocumentMetadata: () => ({ status: "ready", document: { workspaceRevision: 2 } }),
      listPinnedEntities: () => [],
    },
    settings: {
      read: () => ({}),
      readRepository: () => ({ defaultVertical: "software/coding", roles: { defaultReviewer: "reviewer" }, gates: [] }),
    },
    now: () => now,
    executeAction: async () => ({
      outcome: "applied",
      opId: "op-concurrent-write",
      revision: 2,
      evidence: "{}",
      visibility: "center",
    }),
    runtimeSpawner: {
      prepareWorktree: options.prepareWorktree,
      prepareProgress: options.prepareProgress,
      prepareCausalGitHistory: async () => {
        assert.equal(writePortExternalObservation.currentDepth(), 0, "causal git history runs outside write port");
        return null;
      },
      spawn: async () => ({ ok: true }),
      spawnTask: async (spawnPayload: unknown) => {
        spawned.push(spawnPayload);
        return { outcome: "applied", opId: "op-spawn-review", runtimeSessionId: "rt-center-review-1" };
      },
    },
    extracted: {} as Record<string, unknown>,
  };
  Object.assign(context.extracted, context);
  const dispatchKey = reviewDispatchKey(taskId, execution as never, "reviewer");
  const payload = {
    agentId: "reviewer",
    role: "reviewer",
    taskId,
    executionId,
    dispatchKey,
    prompt: "Review the cut",
  };
  return {
    context: context as unknown as RepoCellApiContext,
    payload,
    spawned,
    getTailAssignments: () => tailAssignments,
    supersedeCut: () => {
      taskStatus = "done";
      iteration = 2;
      submissionOpId = "op-submit-2";
    },
    setMaterializationRevision: (rev: number) => {
      materializedHead = rev;
    },
    commitSha,
  };
}

test("spawnCenterReview runs worktree/progress/materialization outside write queue so concurrent writes complete", async () => {
  const worktreeEntered = Promise.withResolvers<void>();
  const releaseWorktree = Promise.withResolvers<void>();
  const progressEntered = Promise.withResolvers<void>();
  const releaseProgress = Promise.withResolvers<void>();
  const observedDepths: number[] = [];

  const fixture = makeCenterReviewContext({
    prepareWorktree: async () => {
      observedDepths.push(writePortExternalObservation.currentDepth());
      worktreeEntered.resolve();
      await releaseWorktree.promise;
      return { cwd: "/repository/.worktrees/.review/fixture" };
    },
    prepareProgress: async () => {
      observedDepths.push(writePortExternalObservation.currentDepth());
      progressEntered.resolve();
      await releaseProgress.promise;
      return { head: "abc1234", changedFiles: 0, unavailable: null };
    },
  });
  const api = createRepoCellApi(fixture.context);

  const reviewPromise = api.spawnCenterReview(fixture.payload, localBinding);
  await worktreeEntered.promise;

  // Negative-control invariant: preparation must NOT have entered enqueueRuntimePublication / write slot.
  assert.equal(fixture.getTailAssignments(), 0, "worktree preparation must not hold the write queue");
  assert.deepEqual(observedDepths, [0]);

  const concurrentWrite = await api.run({ kind: "task-amend", taskId, patches: [] }, localBinding);
  assert.equal(concurrentWrite.outcome, "applied");
  assert.equal(fixture.getTailAssignments(), 1);

  releaseWorktree.resolve();
  await progressEntered.promise;
  assert.equal(fixture.getTailAssignments(), 1, "progress preparation must not enter the write queue");
  assert.deepEqual(observedDepths, [0, 0]);

  const concurrentWrite2 = await api.run({ kind: "task-amend", taskId, patches: [] }, localBinding);
  assert.equal(concurrentWrite2.outcome, "applied");
  assert.equal(fixture.getTailAssignments(), 2);

  releaseProgress.resolve();
  const receipt = await reviewPromise;
  assert.equal(receipt.outcome, "applied");
  assert.equal(fixture.spawned.length, 1);
  assert.equal(fixture.getTailAssignments(), 3);
});

test("spawnCenterReview rechecks the review cut inside the write slot and refuses stale cuts", async () => {
  const worktreeEntered = Promise.withResolvers<void>();
  const releaseWorktree = Promise.withResolvers<void>();

  const fixture = makeCenterReviewContext({
    prepareWorktree: async () => {
      worktreeEntered.resolve();
      await releaseWorktree.promise;
      return { cwd: "/repository/.worktrees/.review/fixture" };
    },
    prepareProgress: async () => ({ head: "abc1234", changedFiles: 0, unavailable: null }),
  });
  const api = createRepoCellApi(fixture.context);

  const reviewPromise = api.spawnCenterReview(fixture.payload, localBinding);
  await worktreeEntered.promise;

  // Cut changes while preparation runs outside the write queue.
  fixture.supersedeCut();
  releaseWorktree.resolve();

  await assert.rejects(reviewPromise, { code: "execution_scope_mismatch" });
  assert.equal(fixture.spawned.length, 0, "stale cut must never spawn a reviewer");
});

test("readsAuthoredWorktree settles pending review report materialization when remote callers omit docChanges", () => {
  const projection = {} as RepoCellApiContext["projection"];
  const reviewExecutionWithoutChanges = {
    kind: "task-review-execution" as const,
    taskId,
    executionId,
    reviewId: "review-1",
  };
  assert.equal(
    readsAuthoredWorktree(reviewExecutionWithoutChanges, "remote-edge", projection, false),
    true,
    "remote-edge review execution without inline docChanges must wait for authored-worktree materialization",
  );
  assert.equal(
    readsAuthoredWorktree(reviewExecutionWithoutChanges, "remote-edge", projection, true),
    false,
    "unmaterialized repositories do not wait for a local worktree",
  );
  assert.equal(
    readsAuthoredWorktree(
      {
        ...reviewExecutionWithoutChanges,
        docChanges: [{ path: "harness/tasks/task/artifacts/reports/r.md", content: "# Report\n" }],
      },
      "local",
      projection,
      false,
    ),
    false,
    "review execution supplying inline docChanges writes the report itself instead of reading disk",
  );
  assert.equal(
    readsAuthoredWorktree({ kind: "task-review-consent" as const, taskId }, "remote-edge", projection, false),
    true,
    "review consent must wait for authored-worktree materialization when materialized locally",
  );
});
