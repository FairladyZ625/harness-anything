// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { appendAuxiliaryRuntimeIngress } from "../src/daemon-host/repo-cell-runtime-ingress.ts";
import { readNodeAutoClaimTaskBasisFromProjection } from "../src/daemon-host/node-auto-claim-basis.ts";
import { continueReviewRework } from "../src/daemon-host/task-return-dispatch.ts";
import { dispatchInReviewCutReview, nodeReviewDispatchCandidate } from "../src/daemon-host/task-review-dispatch.ts";
import { runtimeDeviceSpendRefusal, runtimeDeviceSpendStatus } from "../src/daemon-host/runtime-spend-cap.ts";
import { proofFor } from "../src/daemon-host/repo-cell-proof.ts";
import { cellCodedError } from "../src/daemon-host/repo-cell-errors.ts";

function nodeDispatchRow(nodeId: string, runtimeSessionId: string, totalTokens: number, model = "claude-sonnet-4-5") {
  return {
    event: {
      source: { kind: "node", nodeId },
      occurredAt: "2026-12-07T06:00:00.000Z",
      payload: {
        dispatchId: `dispatch_${runtimeSessionId}`,
        runtimeSessionId,
        startedAt: "2026-12-07T06:00:00.000Z",
        definitionSnapshot: { model },
      },
    },
    metrics: {
      inputTokens: totalTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens,
    },
  };
}

test("center runtime ingress refuses subsequent dispatches once a device exceeds its cumulative token cap", () => {
  const repoId = "repo-device-cap",
    nodeId = "edge-weak-node",
    dispatchKey = "node-dispatch-after-cap",
    hash = createHash("sha256").update(`${repoId}\0${dispatchKey}`).digest("hex"),
    dispatchId = `dispatch_${hash.slice(0, 24)}`,
    runtimeSessionId = `runtime_${hash.slice(24, 48)}`;

  const projection = {
    getEntity: (kind: string) =>
      kind === "settings"
        ? {
            value: {
              runtime: { executionUsageLimit: 0, deviceUsageLimit: 1_000, deviceSpendLimitCents: 0 },
            },
          }
        : null,
    readRuntimeDispatchByDispatchKey: () => null,
    readRuntimeDispatchesByTaskExecution: () => [],
    readRuntimeDispatchPage: () => ({
      rows: [
        // Single external CLI run overshot 1,000 limit to 1,180 tokens.
        nodeDispatchRow(nodeId, "runtime_prior_overshoot", 1_180),
      ],
      done: true,
      nextCursor: null,
    }),
    readRuntimeSessionEventsByType: () => [],
    currentLease: () => null,
    readDispatchLifecycle: () => ({ status: "ready", rows: [] }),
  };

  // Status honestly exposes the single-run overage (+180 tokens).
  const status = runtimeDeviceSpendStatus(projection as never, nodeId, { maxTokens: 1_000, maxCostUsd: null });
  assert.equal(status.exceeded, true);
  assert.equal(status.usedTokens, 1_180);
  assert.equal(status.overageTokens, 180);

  // Subsequent dispatch from the capped device is 100% refused at center ingress.
  const cell = {
    input: { repoId },
    projection,
    store: { readHead: () => ({ revision: 10 }) },
    now: () => "2026-12-07T06:10:00.000Z",
    cellCodedError,
    requiredCellText: (v: unknown) => String(v),
  };

  assert.throws(
    () =>
      appendAuxiliaryRuntimeIngress(
        cell as never,
        {
          kind: "event",
          opId: "op_after_cap",
          type: "runtime_dispatch_requested",
          dispatchContext: { role: null, taskId: null, executionId: null },
          payload: {
            dispatchId,
            runtimeSessionId,
            dispatchKey,
            instanceId: "inst-1",
            taskId: null,
            executionId: null,
            role: null,
          },
        } as never,
        {
          actor: { principal: { personId: "person_owner" }, executor: null },
          source: { kind: "node", nodeId },
        } as never,
      ),
    (error: unknown) =>
      error instanceof Error &&
      (error as Error & { readonly code?: string }).code === "device_spend_cap_exceeded" &&
      /overage \+180 tokens/u.test(error.message),
  );

  // An uncapped sibling device is not refused.
  assert.equal(
    runtimeDeviceSpendRefusal(projection as never, "edge-healthy-node", { maxTokens: 1_000, maxCostUsd: null }),
    null,
  );
});

test("auto-claim basis returns zero claimable candidates once a device exceeds its spend cap", () => {
  let listCandidateCalled = false;
  const projection = {
    readCut: () => ({ status: "ready", watermark: 10, sourceRevision: 10 }),
    list: (query: { readonly leaseOnly?: boolean }) => {
      if (!query.leaseOnly) listCandidateCalled = true;
      return { status: "ready", rows: [], watermark: 10, sourceRevision: 10, warnings: [] };
    },
    readRuntimeDispatchPage: () => ({
      rows: [nodeDispatchRow("edge-capped", "runtime_1", 2_000)],
      done: true,
      nextCursor: null,
    }),
    readRuntimeSessionEventsByType: () => [],
  };
  const basis = readNodeAutoClaimTaskBasisFromProjection(projection as never, {
    repoId: "repo-1",
    nodeId: "edge-capped",
    candidateTaskIds: ["task_a", "task_b"],
    deviceSpendLimit: { maxTokens: 1_000, maxCostUsd: null },
  });
  assert.equal(basis.deviceSpendStatus?.exceeded, true);
  assert.equal(basis.deviceSpendStatus?.overageTokens, 1_000);
  assert.deepEqual(basis.candidates.rows, []);
  assert.equal(listCandidateCalled, false, "capped device must not hydrate candidate tasks for auto-claim");
});

test("continueReviewRework raises awaits to task owner when returnBudget is exhausted", async () => {
  const writtenActions: Record<string, unknown>[] = [],
    snapshot = {
      task: {
        taskId: "task_dos_1",
        status: "in_review",
        iteration: 2,
        createdBy: { principal: { personId: "person_maintainer" }, executor: null },
      },
      executions: [
        { executionId: "exe_0", iteration: 0, state: "changes_requested", submission: { commitSha: null } },
        { executionId: "exe_1", iteration: 1, state: "changes_requested", submission: { commitSha: null } },
        { executionId: "exe_2", iteration: 2, state: "submitted", submission: { commitSha: null } },
      ],
      reviews: [
        {
          reviewId: "rev_0",
          executionId: "exe_0",
          iteration: 0,
          verdict: "changes_requested",
          reviewedAt: "2026-12-07T05:00:00.000Z",
          reason: "low quality 1",
        },
        {
          reviewId: "rev_1",
          executionId: "exe_1",
          iteration: 1,
          verdict: "changes_requested",
          reviewedAt: "2026-12-07T05:10:00.000Z",
          reason: "low quality 2",
        },
        {
          reviewId: "rev_2",
          executionId: "exe_2",
          iteration: 2,
          verdict: "changes_requested",
          reviewedAt: "2026-12-07T05:20:00.000Z",
          reason: "low quality 3",
          findings: [{ findingId: "F1", blocking: true, text: "broken" }],
          resolutions: [],
        },
      ],
      reviewResponses: [],
    },
    cell = {
      requiredCellText: (v: unknown) => String(v),
      now: () => "2026-12-07T05:20:01.000Z",
      settings: {
        readRepository: () => ({
          reviewReturnBudget: 2,
          review: { circuitBreakerMaxReturns: 0, circuitBreakerWindowMinutes: 60 },
        }),
      },
      projection: {
        read: () => ({ snapshot, packagePath: "tasks/task_dos_1" }),
        readRelationEdge: () => null,
      },
    };

  const result = await continueReviewRework(
    cell as never,
    {
      type: "review_recorded",
      taskId: "task_dos_1",
      payload: { review: { reviewId: "rev_2" } },
    } as never,
    {
      actor: { principal: { personId: "person_reviewer" }, executor: { kind: "agent", id: "runtime-session:r1" } },
      source: "local",
    } as never,
    { outcome: "applied", opId: "op_rev_2", revision: 20 } as never,
    async (action) => {
      writtenActions.push(action as unknown as Record<string, unknown>);
      return { outcome: "applied", opId: "op_await_1", revision: 21 } as never;
    },
  );

  assert.equal(writtenActions.length, 1);
  assert.equal(writtenActions[0]?.kind, "relation-relate");
  assert.equal(writtenActions[0]?.sourceRef, "task/task_dos_1");
  assert.equal(writtenActions[0]?.targetRef, "person/person_maintainer");
  assert.equal(writtenActions[0]?.relationType, "awaits");
  assert.equal((result.steps ?? []).length, 1);
});

test("submission circuit breaker stops automatic high-trust reviewer dispatch and raises awaits", async () => {
  const writtenActions: Record<string, unknown>[] = [];
  let spawnCalled = false;
  const execution = {
      executionId: "exe_2",
      iteration: 2,
      state: "submitted",
      submission: {
        commitSha: null,
        completionClaim: "attempt 3",
        deliverables: ["a"],
        outputs: [],
        verificationNotes: [],
        knownGaps: [],
        residualRisks: [],
        completionContract: {
          gates: [],
          closeoutGates: { review: true, consent: false, factDisposition: false },
          reviewer: { agentId: "closeout-reviewer" },
        },
      },
    },
    snapshot = {
      task: {
        taskId: "task_dos_2",
        status: "in_review",
        iteration: 2,
        createdBy: { principal: { personId: "person_maintainer" }, executor: null },
        completionGateIds: [],
      },
      executions: [
        { executionId: "exe_0", iteration: 0, state: "changes_requested", submission: execution.submission },
        { executionId: "exe_1", iteration: 1, state: "changes_requested", submission: execution.submission },
        execution,
      ],
      reviews: [
        {
          reviewId: "rev_0",
          executionId: "exe_0",
          iteration: 0,
          verdict: "changes_requested",
          reviewedAt: "2026-12-07T06:00:00.000Z",
          findings: [{ findingId: "F1", blocking: true, text: "bad" }],
          resolutions: [],
        },
        {
          reviewId: "rev_1",
          executionId: "exe_1",
          iteration: 1,
          verdict: "changes_requested",
          reviewedAt: "2026-12-07T06:05:00.000Z",
          findings: [{ findingId: "F2", blocking: true, text: "still bad" }],
          resolutions: [],
        },
      ],
      reviewResponses: [],
    },
    cell = {
      rootDir: process.cwd(),
      input: { repoId: "repo-1" },
      now: () => "2026-12-07T06:10:00.000Z",
      settings: {
        readRepository: () => ({
          reviewReturnBudget: 5,
          review: { circuitBreakerMaxReturns: 2, circuitBreakerWindowMinutes: 30 },
          roles: { defaultReviewer: "closeout-reviewer" },
        }),
      },
      service: {
        read: async () => ({ snapshot, packagePath: "tasks/task_dos_2" }),
      },
      projection: {
        read: () => ({ snapshot, packagePath: "tasks/task_dos_2" }),
        readTaskSubmissionOperation: () => "op_submit_2",
        readRelationEdge: () => null,
        readLeaseIntervals: () => [
          { executionId: "exe_2", holder: { source: { kind: "node", nodeId: "edge-weak-1" } } },
        ],
      },
      runtimeSpawner: {
        spawn: async () => {
          spawnCalled = true;
          return {};
        },
      },
    };

  // 1. Node review auto-dispatch candidate is suppressed (returns null).
  const candidate = nodeReviewDispatchCandidate(cell as never, {
    taskId: "task_dos_2",
    requiredNodeId: "edge-weak-1",
  });
  assert.equal(candidate, null, "tripped circuit breaker must suppress node auto-review candidate");

  // 2. Submit-time automatic review dispatch is suppressed and raises awaits to owner.
  const dispatched = await dispatchInReviewCutReview(
    cell as never,
    "task_dos_2",
    { kind: "task-submit", taskId: "task_dos_2" } as never,
    {
      actor: { principal: { personId: "person_worker" }, executor: null },
      source: { kind: "node", nodeId: "edge-weak-1" },
    } as never,
    { outcome: "applied", opId: "op_submit_2", revision: 30 } as never,
    async (action) => {
      writtenActions.push(action as unknown as Record<string, unknown>);
      return { outcome: "applied", opId: "op_await_2", revision: 31 } as never;
    },
    "op_submit_2",
  );
  assert.equal(spawnCalled, false, "high-trust reviewer must NOT be spawned when circuit breaker is tripped");
  assert.equal(writtenActions.length, 1);
  assert.equal(writtenActions[0]?.kind, "relation-relate");
  assert.equal(writtenActions[0]?.relationType, "awaits");
  assert.equal(writtenActions[0]?.targetRef, "person/person_maintainer");
  assert.match(dispatched?.warnings[0] ?? "", /circuit breaker/u);
});

test("submitting runtime cannot self-review a circuit-broken cut (no self-review bypass)", async () => {
  const workerActor = {
      principal: { personId: "person_worker" },
      executor: { kind: "agent" as const, id: "runtime-session:runtime_weak_worker" },
    },
    snapshot = {
      task: {
        taskId: "task_dos_3",
        status: "in_review",
        currentNode: "review",
        iteration: 2,
        createdBy: { principal: { personId: "person_maintainer" }, executor: null },
        completionGateIds: [],
      },
      executions: [
        {
          executionId: "exe_2",
          iteration: 2,
          state: "submitted",
          actor: workerActor,
          submission: {
            commitSha: null,
            completionClaim: "attempt",
            deliverables: ["a"],
            outputs: [],
            verificationNotes: [],
            knownGaps: [],
            residualRisks: [],
            completionContract: {
              gates: [],
              closeoutGates: { review: true, consent: false, factDisposition: false },
              reviewer: { agentId: "closeout-reviewer" },
            },
          },
        },
      ],
      reviews: [],
      reviewResponses: [],
      lease: null,
    },
    projection = {
      readRuntimeSession: () => ({
        runtimeSessionId: "runtime_weak_worker",
        definitionSnapshotRef: "def_1",
        taskBindings: [{ taskId: "task_dos_3", executionId: "exe_2" }],
      }),
      readRuntimeDispatch: () => ({
        payload: { dispatchId: "dispatch_0123456789abcdef01234567", role: "implementer", dispatchKey: "impl-key" },
      }),
      getEntity: () => null,
    };

  await assert.rejects(
    () =>
      proofFor(
        {
          type: "RecordReview",
          taskId: "task_dos_3",
          executionId: "exe_2",
          reviewId: "review_self_attempt",
          verdict: "approved",
          actor: workerActor,
          reason: "self approve",
          evidenceChecked: ["none"],
          commitSha: null,
          iteration: 2,
          contentDigest: "sha256:0000",
          submissionDigest: "sha256:0000",
          occurredAt: "2026-12-07T06:15:00.000Z",
          workspaceRevision: 40,
          opId: "op_self_review",
          findings: [],
          resolutions: [],
        } as never,
        snapshot as never,
        {
          actor: workerActor,
          source: { kind: "node", nodeId: "edge-weak-1" },
          authorizationDecision: { outcome: "allowed", policyRef: "policy:test" },
        } as never,
        projection as never,
        process.cwd(),
        () => ({ reviewIndependence: "execution", reviewReturnBudget: 2 }) as never,
      ),
    (error: unknown) =>
      error instanceof Error &&
      (error as Error & { readonly code?: string }).code === "runtime_task_self_review_forbidden",
  );
});
