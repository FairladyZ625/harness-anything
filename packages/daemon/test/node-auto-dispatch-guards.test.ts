// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { REPLAY_TASK_GRAPH, submissionDigest, type ExecutionV1 } from "@harness-anything/kernel";
import {
  nodeReviewDispatchCandidate,
  prepareTaskReviewDispatch,
  reviewDispatchKey,
} from "../src/daemon-host/task-review-dispatch.ts";
import { nodeReworkDispatchCandidate } from "../src/daemon-host/task-return-dispatch.ts";
import { lifecycleReadForSync } from "./dispatch-lifecycle-read.fixtures.ts";

function makeReviewCell(options: {
  readonly taskId: string;
  readonly executionId: string;
  readonly dispatchesByKey?: ReadonlyMap<
    string,
    { readonly event: Record<string, unknown>; readonly settled: boolean }
  >;
  readonly reviews?: readonly Record<string, unknown>[];
  readonly reviewDispatchIntent?: Record<string, unknown>;
  readonly intentAmendmentRevision?: number;
  readonly repositoryDefaultReviewer?: string;
}) {
  const { taskId, executionId } = options,
    submission = {
      commitSha: "a".repeat(40),
      completionClaim: "Complete.",
      deliverables: [],
      outputs: [],
      verificationNotes: ["verified"],
      knownGaps: [],
      residualRisks: [],
      completionContract: { gates: [], closeoutGates: { review: true, consent: true, factDisposition: false } },
      artifacts: [],
    },
    execution = {
      schema: "execution/v1",
      executionId,
      iteration: 0,
      state: "submitted",
      submission,
    } as unknown as ExecutionV1,
    snapshot = {
      task: {
        schema: "task/v2",
        taskId,
        title: "Review guard test",
        taskClass: "standard",
        status: "in_review",
        graph: REPLAY_TASK_GRAPH,
        currentNode: "review",
        iteration: 0,
        createdBy: { principal: { personId: "owner" }, executor: null },
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
        ...(options.reviewDispatchIntent ? { reviewDispatchIntent: options.reviewDispatchIntent } : {}),
      },
      revision: 10,
      executions: [execution],
      reviews: options.reviews ?? [],
      reviewResponses: [],
      edgesTaken: [],
      lease: null,
    },
    dispatchesByKey = options.dispatchesByKey ?? new Map(),
    dispatchesBySession = new Map<string, { readonly event: Record<string, unknown>; readonly settled: boolean }>(),
    taskReads = { count: 0 };
  for (const row of dispatchesByKey.values()) {
    const payload = row.event.payload as { readonly runtimeSessionId: string };
    dispatchesBySession.set(payload.runtimeSessionId, row);
  }
  const intentOpId = "op-intent-amend";
  const cell = {
    input: { repoId: "repo-review-guards" },
    rootDir: process.cwd(),
    projection: {
      read: () => {
        taskReads.count++;
        return { snapshot, packagePath: `tasks/${taskId}`, watermark: 10, sourceRevision: 10 };
      },
      readLatestLeaseIntervalForExecution: () => ({
        taskId,
        executionId,
        acquiredRevision: 1,
        holder: { source: { kind: "node", nodeId: "node-edge" }, actor: { executor: null } },
      }),
      readRuntimeDispatchesByTaskExecution: () => [],
      readRuntimeDispatchesByTaskIds: () => [],
      readRuntimeDispatchByDispatchKey: (key: string) => {
        const found = dispatchesByKey.get(key);
        return found ? { event: found.event } : null;
      },
      readRuntimeSession: () => null,
      readRuntimeSessionEventsByType: (runtimeSessionId: string, types: readonly string[]) => {
        const found = dispatchesBySession.get(runtimeSessionId);
        if (!found?.settled) return [];
        if (types.includes("runtime_session_outcome_observed")) return [{ payload: { outcome: "succeeded" } }];
        return [];
      },
      readDispatchLifecycle: (query: { readonly by: string; readonly dispatchIds?: readonly string[] }) => {
        if (query.by === "dispatch" && query.dispatchIds?.length === 1) {
          const id = query.dispatchIds[0]!;
          const found = [...dispatchesByKey.values()].find(
            (row) => (row.event.payload as { readonly dispatchId: string }).dispatchId === id,
          );
          if (!found) return { status: "ready", watermark: 10, sourceRevision: 10, rows: [], nextCursor: null };
          const payload = found.event.payload as { readonly dispatchId: string; readonly runtimeSessionId: string };
          return lifecycleReadForSync([
            {
              ...payload,
              process: found.settled ? "exited" : "alive",
              attemptSettled: found.settled,
              outcome: found.settled ? "succeeded" : null,
            },
          ])(query as never);
        }
        return { status: "ready", watermark: 10, sourceRevision: 10, rows: [], nextCursor: null };
      },
      readDocument: () => ({ document: null }),
      readTaskSubmissionOperation: () => "op-submit",
      readEventList: () =>
        options.intentAmendmentRevision === undefined
          ? { rows: [], hasMore: false, nextCursor: null }
          : {
              rows: [
                {
                  revision: options.intentAmendmentRevision,
                  opId: intentOpId,
                  eventId: "evt-intent",
                  schema: "task-event/v1",
                  type: "task_amended",
                  occurredAt: "2026-12-02T00:00:00.000Z",
                  actor: { personId: "owner", executorId: null },
                  entityRefs: [`task/${taskId}`],
                },
              ],
              hasMore: false,
              nextCursor: null,
            },
    },
    settings: {
      readRepository: () => ({
        defaultVertical: "software/coding",
        roles: { defaultReviewer: options.repositoryDefaultReviewer ?? "closeout-reviewer" },
      }),
    },
    store: {
      readHead: () => ({ revision: 10 }),
      readEntityDeclarations: () => [],
      readEvent: (opId: string) =>
        opId === intentOpId && options.intentAmendmentRevision !== undefined
          ? {
              schema: "task-event/v1",
              type: "task_amended",
              workspaceRevision: options.intentAmendmentRevision,
              payload: { mutation: { fields: ["reviewDispatchIntent"] } },
            }
          : null,
    },
  } as unknown as Parameters<typeof nodeReviewDispatchCandidate>[0];
  return {
    cell,
    execution,
    digest: submissionDigest(submission as never),
    taskReads,
    taskRow: { taskId, packagePath: `tasks/${taskId}`, snapshot },
  };
}

function makeReviewDispatchRow(
  dispatchKey: string,
  suffix: string,
  workspaceRevision: number,
  settled: boolean,
  agentId = "closeout-reviewer",
) {
  return {
    settled,
    event: {
      workspaceRevision,
      opId: `op-${suffix}`,
      payload: {
        dispatchId: `dispatch_${suffix}`,
        runtimeSessionId: `runtime_${suffix}`,
        taskId: "task-rev",
        executionId: "exe-rev",
        role: "reviewer",
        agentId,
        instanceId: "inst-1",
        dispatchKey,
      },
    },
  };
}

test("nodeReviewDispatchCandidate short-circuits once current cut is reviewed, allows 1 explicit intent, and caps auto retries", async () => {
  const taskId = "task-rev",
    executionId = "exe-rev";

  // 1. Positive control: unreviewed cut dispatches attempt 0 automatically.
  const initial = makeReviewCell({ taskId, executionId });
  const first = nodeReviewDispatchCandidate(initial.cell, { taskId, requiredNodeId: "node-edge" });
  assert.equal(first?.kind, "review");
  assert.equal(first?.payload.agentId, "closeout-reviewer");
  const readsBeforePageCandidate = initial.taskReads.count;
  assert.deepEqual(
    nodeReviewDispatchCandidate(initial.cell, {
      taskId,
      requiredNodeId: "node-edge",
      taskRow: initial.taskRow as never,
    }),
    first,
  );
  assert.equal(
    initial.taskReads.count,
    readsBeforePageCandidate + 1,
    "a candidate page row must remove one of the candidate's task point reads",
  );
  process.stdout.write(
    `AUTO_DISPATCH_TASK_READ_BUDGET ${JSON.stringify({
      candidateRows: 1,
      beforePointReads: readsBeforePageCandidate,
      afterPointReads: initial.taskReads.count - readsBeforePageCandidate,
    })}\n`,
  );

  const baseKey = reviewDispatchKey(taskId, initial.execution, "closeout-reviewer");
  const dispatch0 = makeReviewDispatchRow(baseKey, "r0", 5, true);

  // 2. Negative control: once current cut has a recorded review, both node and centerFallback return null.
  const reviewed = makeReviewCell({
    taskId,
    executionId,
    dispatchesByKey: new Map([[baseKey, dispatch0]]),
    reviews: [
      {
        reviewId: "review-dispatch_r0",
        executionId,
        submissionDigest: initial.digest,
        verdict: "approved",
        actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "runtime-session:runtime_r0" } },
      },
    ],
  });
  assert.equal(nodeReviewDispatchCandidate(reviewed.cell, { taskId, requiredNodeId: "node-edge" }), null);
  assert.equal(nodeReviewDispatchCandidate(reviewed.cell, { taskId, centerFallback: true }), null);

  // 3. Positive + negative control for explicit intent naming another reviewer (reviewer):
  //    allows 1 dispatch for reviewer, then stops once reviewer settles/records its review.
  const otherReviewerKey = reviewDispatchKey(taskId, initial.execution, "reviewer");
  const intentOtherPending = makeReviewCell({
    taskId,
    executionId,
    dispatchesByKey: new Map([[baseKey, dispatch0]]),
    reviews: [
      {
        reviewId: "review-dispatch_r0",
        executionId,
        submissionDigest: initial.digest,
        verdict: "approved",
        actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "runtime-session:runtime_r0" } },
      },
    ],
    reviewDispatchIntent: { executionId, reviewerId: "reviewer" },
    intentAmendmentRevision: 8,
  });
  const otherCandidate = nodeReviewDispatchCandidate(intentOtherPending.cell, { taskId, requiredNodeId: "node-edge" });
  assert.equal(otherCandidate?.payload.agentId, "reviewer");
  assert.equal(otherCandidate?.dispatchKey, otherReviewerKey);

  const intentOtherDone = makeReviewCell({
    taskId,
    executionId,
    dispatchesByKey: new Map([
      [baseKey, dispatch0],
      [otherReviewerKey, makeReviewDispatchRow(otherReviewerKey, "rev0", 9, true, "reviewer")],
    ]),
    reviews: [
      {
        reviewId: "review-dispatch_r0",
        executionId,
        submissionDigest: initial.digest,
        verdict: "approved",
        actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "runtime-session:runtime_r0" } },
      },
      {
        reviewId: "review-dispatch_rev0",
        executionId,
        submissionDigest: initial.digest,
        verdict: "approved",
        actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "runtime-session:runtime_rev0" } },
      },
    ],
    reviewDispatchIntent: { executionId, reviewerId: "reviewer" },
    intentAmendmentRevision: 8,
  });
  assert.equal(nodeReviewDispatchCandidate(intentOtherDone.cell, { taskId, requiredNodeId: "node-edge" }), null);

  // 4. Explicit re-review by the same reviewer via task_amended intentRevision: allows attempt 1, then stops.
  const sameReviewerPending = makeReviewCell({
    taskId,
    executionId,
    dispatchesByKey: new Map([[baseKey, dispatch0]]),
    reviews: [
      {
        reviewId: "review-dispatch_r0",
        executionId,
        submissionDigest: initial.digest,
        verdict: "approved",
        actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "runtime-session:runtime_r0" } },
      },
    ],
    reviewDispatchIntent: { executionId, reviewerId: "closeout-reviewer" },
    intentAmendmentRevision: 8,
  });
  const reReviewCandidate = nodeReviewDispatchCandidate(sameReviewerPending.cell, {
    taskId,
    requiredNodeId: "node-edge",
  });
  assert.equal(reReviewCandidate?.dispatchKey, `${baseKey}:attempt1`);

  const sameReviewerDone = makeReviewCell({
    taskId,
    executionId,
    dispatchesByKey: new Map([
      [baseKey, dispatch0],
      [`${baseKey}:attempt1`, makeReviewDispatchRow(`${baseKey}:attempt1`, "r1", 9, true)],
    ]),
    reviews: [
      {
        reviewId: "review-dispatch_r0",
        executionId,
        submissionDigest: initial.digest,
        verdict: "approved",
        actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "runtime-session:runtime_r0" } },
      },
      {
        reviewId: "review-dispatch_r1",
        executionId,
        submissionDigest: initial.digest,
        verdict: "approved",
        actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "runtime-session:runtime_r1" } },
      },
    ],
    reviewDispatchIntent: { executionId, reviewerId: "closeout-reviewer" },
    intentAmendmentRevision: 8,
  });
  assert.equal(nodeReviewDispatchCandidate(sameReviewerDone.cell, { taskId, requiredNodeId: "node-edge" }), null);

  // 5. Auto-review retry cap: 1 settled attempt without review retries once (attempt 1);
  //    2 settled attempts without review stop automatic dispatch while manual dispatch-review remains unblocked.
  const oneFailed = makeReviewCell({
    taskId,
    executionId,
    dispatchesByKey: new Map([[baseKey, dispatch0]]),
  });
  assert.equal(
    nodeReviewDispatchCandidate(oneFailed.cell, { taskId, requiredNodeId: "node-edge" })?.dispatchKey,
    `${baseKey}:attempt1`,
  );

  const twoFailed = makeReviewCell({
    taskId,
    executionId,
    dispatchesByKey: new Map([
      [baseKey, dispatch0],
      [`${baseKey}:attempt1`, makeReviewDispatchRow(`${baseKey}:attempt1`, "r1", 6, true)],
    ]),
  });
  assert.equal(nodeReviewDispatchCandidate(twoFailed.cell, { taskId, requiredNodeId: "node-edge" }), null);
  assert.equal(nodeReviewDispatchCandidate(twoFailed.cell, { taskId, centerFallback: true }), null);

  const manual = await prepareTaskReviewDispatch(
    twoFailed.cell,
    { kind: "task-dispatch-review", taskIds: [taskId] },
    { actor: { principal: { personId: "owner" }, executor: null }, source: "local" },
  );
  assert.equal(manual.steps.length, 1);
  assert.equal((manual.steps[0] as { readonly kind?: string }).kind, "node");
});

test("nodeReworkDispatchCandidate skips already-dispatched return keys including resume fallback and allows new arrangement", () => {
  const taskId = "task-rework-guard",
    executionId = "exe-rework-guard",
    submittingEvent = {
      schema: "agent-runtime-event/v1",
      type: "runtime_dispatch_requested",
      eventId: "evt-submitting",
      opId: "op-submitting",
      workspaceRevision: 3,
      taskId,
      source: { kind: "node", nodeId: "node-laptop" },
      occurredAt: "2026-12-01T00:00:00.000Z",
      payload: {
        dispatchId: "dispatch_submitting_01",
        runtimeSessionId: "runtime_submitting_01",
        taskId,
        executionId,
        role: "worker",
        agentId: "hydrogen",
        instanceId: "inst-1",
        definitionSnapshot: { kindId: "codex", instanceId: "inst-1", model: "model-1" },
        provider: { instance: "inst-1", model: "model-1" },
        startedAt: "2026-12-01T00:00:00.000Z",
      },
    };
  let existingKeys = new Set<string>(),
    arrangement: Record<string, unknown> | undefined;
  const makeCell = () =>
    ({
      input: { repoId: "repo-rework-guard" },
      rootDir: "/tmp/repo-rework-guard",
      projection: {
        read: () => ({
          packagePath: `tasks/${taskId}`,
          snapshot: {
            task: {
              schema: "task/v2",
              taskId,
              title: "Rework guard",
              taskClass: "standard",
              status: "active",
              graph: REPLAY_TASK_GRAPH,
              currentNode: "implementation",
              iteration: 1,
              createdBy: { principal: { personId: "owner" }, executor: null },
              completionGateIds: [],
              presetSnapshotDigest: null,
              pinned: false,
              ...(arrangement ? { executionArrangement: arrangement } : {}),
            },
            revision: 5,
            executions: [
              {
                schema: "execution/v1",
                executionId,
                iteration: 0,
                state: "changes_requested",
                submission: {
                  completionClaim: "Initial.",
                  verificationNotes: [],
                  knownGaps: [],
                  residualRisks: [],
                },
              },
            ],
            reviews: [
              {
                executionId,
                verdict: "changes_requested",
                reviewId: "review-1",
                reviewedAt: "2026-12-01T00:01:00.000Z",
                reason: "needs fix",
              },
            ],
            lease: null,
          },
        }),
        readTaskIndex: () => ({ rows: [] }),
        readLeaseIntervals: () => [
          {
            executionId,
            acquiredRevision: 2,
            holder: {
              source: { kind: "node", nodeId: "node-laptop" },
              actor: { executor: { id: "runtime-session:runtime_submitting_01" } },
            },
          },
        ],
        readLatestLeaseIntervalForExecution: () => ({
          executionId,
          acquiredRevision: 2,
          holder: {
            source: { kind: "node", nodeId: "node-laptop" },
            actor: { executor: { id: "runtime-session:runtime_submitting_01" } },
          },
        }),
        readRuntimeDispatchesByTaskExecution: () => [{ event: submittingEvent }],
        readRuntimeDispatchByDispatchKey: (key: string) =>
          existingKeys.has(key)
            ? { event: { opId: "op-existing", payload: { dispatchId: "d", runtimeSessionId: "s" } } }
            : null,
        readRuntimeSession: () => ({
          liveness: "exited",
          outcome: "succeeded",
          providerSessionId: "provider-session-1",
          kindId: "codex",
          lastObservedAt: "2026-12-01T00:02:00.000Z",
        }),
        readRuntimeSessionEventsByType: () => [],
        readDispatchLifecycle: (query: unknown) =>
          lifecycleReadForSync([
            {
              ...(submittingEvent.payload as Record<string, unknown>),
              process: "exited",
              attemptSettled: true,
              outcome: "succeeded",
            } as never,
          ])(query as never),
        readDocument: () => ({ document: null }),
        readRuntimeDispatchByResumeSource: () => null,
        readRuntimeDispatchesByAttemptGroup: () => [],
        readTaskRelationsBySources: () => [],
      },
      settings: { readRepository: () => ({ roles: { defaultWorker: "hydrogen" } }) },
    }) as unknown as Parameters<typeof nodeReworkDispatchCandidate>[0];

  const resumeKey = `task-return:${taskId}:${executionId}:review-1:resume`,
    freshKey = `task-return:${taskId}:${executionId}:review-1:fresh`;

  // 1. Positive control: no prior rework dispatch emits resume candidate with fresh fallbackPayload.
  const first = nodeReworkDispatchCandidate(makeCell(), { taskId, requiredNodeId: "node-laptop" });
  assert.equal(first?.kind, "rework");
  assert.equal(first?.dispatchKey, resumeKey);
  assert.equal(first?.fallbackPayload?.dispatchKey, freshKey);

  // 2. Negative control: existing fresh key blocks automatic re-dispatch.
  existingKeys = new Set([freshKey]);
  assert.equal(nodeReworkDispatchCandidate(makeCell(), { taskId, requiredNodeId: "node-laptop" }), null);

  // 3. Negative control: existing resume key also blocks automatic re-dispatch.
  existingKeys = new Set([resumeKey]);
  assert.equal(nodeReworkDispatchCandidate(makeCell(), { taskId, requiredNodeId: "node-laptop" }), null);

  // 4. Positive + negative control for manual ha task rework arrangement:
  //    unready arrangement returns null; ready new arrangement emits candidate; settled arrangement key blocks re-dispatch.
  arrangement = {
    id: "arr-manual-1",
    executionId,
    submissionDigest: "sha256:" + "a".repeat(64),
    iteration: 1,
    actor: { principal: { personId: "owner" }, executor: null },
    source: "local",
    reason: "Manual rework",
    ready: false,
    agentId: "hydrogen",
  };
  assert.equal(nodeReworkDispatchCandidate(makeCell(), { taskId, requiredNodeId: "node-laptop" }), null);

  arrangement = { ...arrangement, ready: true };
  const arranged = nodeReworkDispatchCandidate(makeCell(), { taskId, requiredNodeId: "node-laptop" });
  assert.equal(arranged?.dispatchKey, "task-arrangement:arr-manual-1");

  existingKeys = new Set([freshKey, "task-arrangement:arr-manual-1"]);
  assert.equal(nodeReworkDispatchCandidate(makeCell(), { taskId, requiredNodeId: "node-laptop" }), null);
});
