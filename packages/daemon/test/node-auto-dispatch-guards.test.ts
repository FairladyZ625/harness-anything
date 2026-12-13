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
import { openNodeAutoDispatchLoop, type NodeAutoDispatchCandidate } from "../src/daemon-host/node-auto-dispatch.ts";
import { makeRepoReadRuntime } from "../src/daemon-host/repo-read-runtime.ts";
import { lifecycleReadForSync } from "./dispatch-lifecycle-read.fixtures.ts";

function deferredCompletion() {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function dispatchCandidate(key: string): NodeAutoDispatchCandidate {
  return {
    repoId: "repo-edge-concurrency",
    taskId: `task-${key}`,
    executionId: `exe-${key}`,
    kind: "review",
    requiredNodeId: "node-edge",
    dispatchKey: key,
    payload: { dispatchKey: key },
  };
}

/** Yields whole macrotasks so every already-runnable promise chain settles; no clock is read. */
async function settle(turns = 4): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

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
  readonly ownerVerify?: boolean;
}) {
  const { taskId, executionId } = options,
    priorReview = {
      reviewId: "review-owner-verify",
      iteration: 0,
      verdict: "changes_requested",
      commitSha: "b".repeat(40),
      reviewedAt: "2026-12-01T00:00:00.000Z",
      findings: [
        {
          findingId: "F-owner-verify",
          blocking: true,
          text: "Owner must verify this finding.",
          category: "evidence",
          reverify: "owner-verify",
        },
      ],
      resolutions: [],
    },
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
      iteration: options.ownerVerify ? 1 : 0,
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
        iteration: options.ownerVerify ? 1 : 0,
        createdBy: { principal: { personId: "owner" }, executor: null },
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
        ...(options.reviewDispatchIntent ? { reviewDispatchIntent: options.reviewDispatchIntent } : {}),
      },
      revision: 10,
      executions: [execution],
      reviews: [...(options.ownerVerify ? [priorReview] : []), ...(options.reviews ?? [])],
      reviewResponses: options.ownerVerify
        ? [{ reviewId: priorReview.reviewId, findingId: "F-owner-verify", disposition: "adopt" }]
        : [],
      edgesTaken: [],
      lease: null,
    },
    dispatchesByKey = options.dispatchesByKey ?? new Map(),
    dispatchesBySession = new Map<string, { readonly event: Record<string, unknown>; readonly settled: boolean }>(),
    taskReads = { count: 0 },
    queryReads = { placement: 0, dispatches: 0, settings: 0 };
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
      readLatestLeaseIntervalForExecution: () => {
        queryReads.placement++;
        return {
          taskId,
          executionId,
          acquiredRevision: 1,
          holder: { source: { kind: "node", nodeId: "node-edge" }, actor: { executor: null } },
        };
      },
      readRuntimeDispatchesByTaskExecution: () => {
        queryReads.dispatches++;
        return [];
      },
      readRuntimeDispatchesByTaskIds: () => [],
      readRuntimeDispatchByDispatchKey: (key: string) => {
        queryReads.dispatches++;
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
      readRepository: () => {
        queryReads.settings++;
        return {
          defaultVertical: "software/coding",
          roles: { defaultReviewer: options.repositoryDefaultReviewer ?? "closeout-reviewer" },
        };
      },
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
    queryReads,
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

test("auto-dispatch candidate scan requests only active packages and decision relations", async () => {
  const listQueries: Record<string, unknown>[] = [],
    projection = {
      list: (query: Record<string, unknown>) => {
        listQueries.push(query);
        return { status: "ready", rows: [], warnings: [], watermark: 1, sourceRevision: 1, page: { nextCursor: null } };
      },
    },
    reader = {
      path: "unused",
      withSession: <A>(read: (queries: never) => A) => read(projection as never),
      close: () => undefined,
    },
    runtime = makeRepoReadRuntime({
      repoId: "repo-auto-dispatch-options",
      rootDir: process.cwd(),
      mode: "local",
      openProjectionReader: () => reader as never,
    });
  try {
    await runtime.readNodeAutoDispatchCandidates({ kind: "node", nodeId: "node-edge" });
    assert.deepEqual(listQueries, [
      {
        status: "in_review",
        activePackagesOnly: true,
        presentationStatus: false,
        decisionRelationsOnly: true,
        limit: 500,
      },
      {
        status: "active",
        activePackagesOnly: true,
        presentationStatus: false,
        decisionRelationsOnly: true,
        limit: 500,
      },
    ]);
  } finally {
    await runtime.close();
  }
});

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
  assert.deepEqual(reviewed.queryReads, { placement: 0, dispatches: 0, settings: 0 });

  const ownerVerify = makeReviewCell({ taskId, executionId, ownerVerify: true });
  assert.equal(nodeReviewDispatchCandidate(ownerVerify.cell, { taskId, requiredNodeId: "node-edge" }), null);
  assert.deepEqual(ownerVerify.queryReads, { placement: 0, dispatches: 0, settings: 0 });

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

// Concurrency contract (dec: edge auto-dispatch must not serialize a node's reviews/rework):
// 1. A second candidate starts while the first session's completion is still pending.
// 2. Spawn acceptance, not session completion, reports success (clears reviewDispatchFailure).
// 3. A candidate that is still in flight is never spawned twice.
// 4. Concurrency is bounded by maxConcurrent; a freed slot pulls the next queued candidate.
// 5. A rejected completion is reported once, frees its slot, and leaves no unhandled rejection.
// 6. close() aborts and settles in-flight completions.
test(
  "node auto-dispatch runs distinct candidates concurrently instead of awaiting each completion",
  { timeout: 15_000 },
  async () => {
    const first = deferredCompletion(),
      second = deferredCompletion(),
      spawned: string[] = [],
      succeeded: string[] = [],
      loop = openNodeAutoDispatchLoop({
        read: async () => [dispatchCandidate("a"), dispatchCandidate("b")],
        spawn: async (candidate) => {
          spawned.push(candidate.dispatchKey);
          return { completion: candidate.dispatchKey === "a" ? first.promise : second.promise };
        },
        onSuccess: (candidate) => {
          succeeded.push(candidate.dispatchKey);
        },
        maxConcurrent: 2,
      });
    try {
      const scan = loop.trigger("wake");
      await settle();
      // Positive control: candidate b starts while a's 20-35 minute session is still unresolved.
      // Negative control: a loop that awaits `spawned.completion` in the scan loop leaves spawned === ["a"].
      assert.deepEqual(spawned, ["a", "b"], "the second candidate must start while the first completion is pending");
      assert.deepEqual(
        succeeded,
        ["a", "b"],
        "success (reviewDispatchFailure clearing) is reported at spawn acceptance",
      );
      first.resolve();
      second.resolve();
      await scan;
    } finally {
      await loop.close();
    }
  },
);

test("node auto-dispatch never re-spawns a candidate that is still in flight", { timeout: 15_000 }, async () => {
  const completion = deferredCompletion();
  let spawns = 0;
  const loop = openNodeAutoDispatchLoop({
    read: async () => [dispatchCandidate("a")],
    spawn: async () => {
      spawns += 1;
      return { completion: completion.promise };
    },
    maxConcurrent: 4,
  });
  try {
    const scan = loop.trigger("wake");
    await settle();
    await loop.trigger("second-wake");
    await settle();
    assert.equal(spawns, 1, "an in-flight candidate must not be dispatched again");
    completion.resolve();
    await settle();
    await loop.trigger("third-wake");
    assert.equal(spawns, 1, "an accepted candidate that is still listed must not re-dispatch");
    await scan;
  } finally {
    await loop.close();
  }
});

test(
  "node auto-dispatch bounds concurrency and refills a freed slot from the queued candidates",
  { timeout: 15_000 },
  async () => {
    const completions = new Map([
        ["a", deferredCompletion()],
        ["b", deferredCompletion()],
        ["c", deferredCompletion()],
      ]),
      spawned: string[] = [],
      loop = openNodeAutoDispatchLoop({
        read: async () => [dispatchCandidate("a"), dispatchCandidate("b"), dispatchCandidate("c")],
        spawn: async (candidate) => {
          spawned.push(candidate.dispatchKey);
          return { completion: completions.get(candidate.dispatchKey)!.promise };
        },
        maxConcurrent: 2,
      });
    try {
      const scan = loop.trigger("wake");
      await settle();
      assert.deepEqual(spawned, ["a", "b"], "only maxConcurrent candidates start at once");
      completions.get("a")!.resolve();
      await settle();
      assert.deepEqual(spawned, ["a", "b", "c"], "a settled dispatch must pull the next queued candidate");
      completions.get("b")!.resolve();
      completions.get("c")!.resolve();
      await scan;
    } finally {
      await loop.close();
    }
  },
);

test("node auto-dispatch reports a rejected completion once and frees its slot", { timeout: 15_000 }, async () => {
  const first = deferredCompletion(),
    second = deferredCompletion(),
    failures: string[] = [],
    spawned: string[] = [],
    loop = openNodeAutoDispatchLoop({
      read: async () => [dispatchCandidate("a"), dispatchCandidate("b")],
      spawn: async (candidate) => {
        spawned.push(candidate.dispatchKey);
        return { completion: candidate.dispatchKey === "a" ? first.promise : second.promise };
      },
      onFailure: (candidate, error) => {
        failures.push(`${candidate.dispatchKey}:${(error as Error).message}`);
        return "continue" as const;
      },
      maxConcurrent: 1,
    });
  try {
    const scan = loop.trigger("wake");
    await settle();
    assert.deepEqual(spawned, ["a"], "the bound keeps the second candidate queued");
    first.reject(new Error("session await failed"));
    await settle();
    assert.deepEqual(failures, ["a:session await failed"], "a rejected completion reaches onFailure exactly once");
    assert.deepEqual(spawned, ["a", "b"], "the rejected dispatch releases its slot for the next candidate");
    second.resolve();
    await scan;
  } finally {
    await loop.close();
  }
});

test("node auto-dispatch close aborts and settles an in-flight completion", { timeout: 15_000 }, async () => {
  let aborted = false;
  const loop = openNodeAutoDispatchLoop({
    read: async () => [dispatchCandidate("a")],
    spawn: async (_candidate, signal) => ({
      completion: new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(signal.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      }),
    }),
  });
  const scan = loop.trigger("wake");
  await settle();
  await loop.close();
  await scan;
  assert.equal(aborted, true, "close must abort the in-flight dispatch signal");
});

test("node auto-dispatch rejects a non-positive maxConcurrent", () => {
  for (const maxConcurrent of [0, -1, 1.5])
    assert.throws(
      () =>
        openNodeAutoDispatchLoop({
          read: async () => [],
          spawn: async () => undefined,
          maxConcurrent,
        }),
      /maxConcurrent must be a positive integer/u,
    );
});
