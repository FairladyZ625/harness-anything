// harness-test-tier: fast
import { lifecycleReadForSync } from "./dispatch-lifecycle-read.fixtures.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import {
  historicalReadConclusions,
  REPLAY_TASK_GRAPH,
  submissionDigest,
  validateTaskV2,
  reviewReverifyRoute,
  type ExecutionV1,
  type ReviewV1,
  type DispatchLifecycleQuery,
} from "@harness-anything/kernel";
import { reviewPacket } from "../src/daemon-host/repo-cell-packets.ts";
import { resolveReviewRoutingBinding } from "../src/daemon-host/review-routing-node-resolution.ts";
import { reviewFindingScopePrompt } from "../src/daemon-host/review-prompt-guidance.ts";
import { reviewModePrompt } from "../src/daemon-host/task-review-mode.ts";
import {
  decisionReviewDispatchPrompt,
  dispatchInReviewCutReview,
  dispatchTaskReview,
  prepareTaskReviewDispatch,
  nodeReviewDispatchCandidate,
  reviewDispatchPrompt,
} from "../src/daemon-host/task-review-dispatch.ts";
import { matchesCutReviewDispatchKey, staleCutReviewDispatches } from "../src/daemon-host/review-dispatch-state.ts";
import { reviewDispatchKey } from "../src/daemon-host/review-dispatch-key.ts";
import { taskExecutionPlacement } from "../src/daemon-host/task-execution-placement.ts";
import { openNodeAutoDispatchLoop, parseNodeAutoDispatchSnapshot } from "../src/daemon-host/node-auto-dispatch.ts";
import { nodeReworkDispatchCandidate } from "../src/daemon-host/task-return-dispatch.ts";
import { readLastExecutionWorkerDispatch } from "../src/daemon-host/dispatch-read.ts";
import { runtimeVendorForKind } from "../src/runtime-engine/runtime-inventory.ts";

const sha256 = (body: string | Uint8Array) => createHash("sha256").update(body).digest("hex");

test("review prompts reference the frozen submission without inlining artifacts or their anchors", () => {
  const packagePath = "tasks/task-review-prompt-bounds",
    bigBody = `REVIEW-ARTIFACT-HEAD\n${"raw evidence line\n".repeat(2000)}REVIEW-ARTIFACT-TAIL\n`,
    smallBody = "REVIEW-SMALL-ARTIFACT-FULL-BODY\n",
    execution = {
      executionId: "exe_review_bounds",
      iteration: 1,
      deliveryBaseline: { kind: "commit", commitSha: "b".repeat(40) },
      submission: {
        artifacts: [
          { path: "artifacts/raw-evidence.txt", revision: 1, blobSha256: sha256(bigBody) },
          { path: "artifacts/report.md", revision: 1, blobSha256: sha256(smallBody) },
        ],
      },
    } as unknown as ExecutionV1;
  const prompt = reviewDispatchPrompt({
    taskId: "task_review_bounds",
    packagePath,
    dispatchId: "dispatch_reviewbounds000001",
    execution,
    gates: [],
  });
  assert.match(prompt, /Independently review task task_review_bounds/u);
  assert.match(prompt, /JSON required fields: verdict, reason, evidenceChecked, findings/u);
  assert.match(prompt, /verdict: approved\|changes_requested\|dismissed/u);
  assert.doesNotMatch(prompt, /Owner adjudication context/u);
  assert.match(prompt, /execution-frozen delivery baseline.*b{40}/u);
  assert.match(prompt, /comparison cut frozen at execution start, before the first submission/u);
  assert.match(prompt, /not the delivery head/u);
  assert.match(prompt, /--amend never refreshes it/u);
  assert.match(prompt, /delivered head is the submission's commitSha/u);
  assert.match(prompt, /Read the G33 production-delta result/u);
  assert.match(prompt, /shared Kernel readSubmissionFacts result/u);
  assert.ok(prompt.includes(historicalReadConclusions[0]!.conclusion));
  assert.doesNotMatch(prompt, /REVIEW-ARTIFACT|REVIEW-SMALL-ARTIFACT|bodyTruncatedFromChars/u);
  assert.doesNotMatch(prompt, /raw-evidence\.txt|"artifacts":/u);
  assert.match(prompt, /ha task show task_review_bounds --json/u);
  assert.match(prompt, /reviewAttribution index/u);
  assert.match(prompt, /Implementation node: canonical-local\. Reviewer node: canonical-local/u);
  assert.match(prompt, /ha event list --entity task\/task_review_bounds --cursor/u);
  assert.match(prompt, /ha task dispatches task_review_bounds --json/u);
  assert.match(prompt, /Owner read-only API activity must not be attributed to the worker/u);
  assert.match(prompt, /worker's action is not excused by sharing the owner's principal/u);
  assert.match(prompt, /unknown actors remain asserted\/unverified/u);
  assert.match(prompt, /model\/agent name never establishes executor identity or permission/u);
  assert.match(prompt, /constraints\/authorization at that time/u);
  assert.match(prompt, /Mark the item `unverified`/u);
  assert.match(prompt, /same-node, same-cut evidence/u);
  assert.doesNotMatch(prompt, /For every artifact anchor in that submission/u);
  assert.doesNotMatch(prompt, /registered anchors at their frozen revisions/u);
  assert.match(prompt, /first review.*every blocking finding visible/u);
  assert.match(prompt, /verify any <standing-policy> redlines injected in <task-context>/iu);
  assert.match(prompt, /only derives-linked decisions belong in decisionChecks/u);
  assert.match(
    prompt,
    /A `ci-required` finding records the merge gate's observed check state and can never be blocking/u,
  );
  assert.doesNotMatch(prompt, /previous report at/u);
});

test("execution placement follows the last lease holder's dispatch source", () => {
  const implementationLease = {
      executionId: "exe-placement",
      acquiredRevision: 1,
      holder: {
        source: { kind: "node", nodeId: "node-current" },
        actor: { executor: { id: "runtime-session:current" } },
      },
    },
    dispatch = (runtimeSessionId: string, source: unknown) => ({
      event: {
        source,
        payload: { role: "worker", runtimeSessionId },
      },
    }),
    cell = {
      projection: {
        readLatestLeaseIntervalForExecution: () => implementationLease,
        readRuntimeDispatchesByTaskExecution: () => [
          dispatch("older", { kind: "node", nodeId: "node-old" }),
          dispatch("current", { kind: "node", nodeId: "node-current" }),
        ],
      },
    } as unknown as Parameters<typeof taskExecutionPlacement>[0];
  assert.deepEqual(taskExecutionPlacement(cell, "task-placement", "exe-placement"), {
    kind: "node",
    nodeId: "node-current",
  });
});

test("execution placement uses the requested execution lease after a later execution starts", () => {
  const cell = {
    projection: {
      readLatestLeaseIntervalForExecution: (_taskId: string, executionId: string) =>
        executionId === "exe-submitted"
          ? {
              executionId: "exe-submitted",
              acquiredRevision: 10,
              holder: {
                source: { kind: "node", nodeId: "node-laptop" },
                actor: { executor: { id: "runtime-session:submitted" } },
              },
            }
          : {
              executionId: "exe-next-round",
              acquiredRevision: 20,
              holder: { source: "local", actor: { executor: { id: "owner" } } },
            },
      readRuntimeDispatchesByTaskExecution: () => [
        {
          event: {
            source: { kind: "node", nodeId: "node-laptop" },
            payload: { role: "worker", runtimeSessionId: "submitted" },
          },
        },
      ],
    },
  } as unknown as Parameters<typeof taskExecutionPlacement>[0];
  assert.deepEqual(taskExecutionPlacement(cell, "task-placement", "exe-submitted"), {
    kind: "node",
    nodeId: "node-laptop",
  });
});

test("execution placement does not infer a physical node from non-portable sources", () => {
  const cell = {
    projection: {
      readLatestLeaseIntervalForExecution: () => ({
        executionId: "exe-placement",
        acquiredRevision: 1,
        holder: {
          source: "remote_direct",
          actor: { executor: { id: "runtime-session:current" } },
        },
      }),
      readRuntimeDispatchesByTaskExecution: () => [
        { event: { source: "remote_direct", payload: { role: "worker", runtimeSessionId: "current" } } },
      ],
    },
  } as unknown as Parameters<typeof taskExecutionPlacement>[0];
  assert.deepEqual(taskExecutionPlacement(cell, "task-placement", "exe-placement"), {
    kind: "unresolved",
    reason: "the implementation lease holder has no portable node source",
  });
});

test("explicit review dispatch stays pending when its execution source cannot be resolved", async () => {
  const taskId = "task-review-placement-unresolved",
    executionId = "execution-review-placement-unresolved",
    snapshot = {
      task: {
        schema: "task/v2",
        taskId,
        title: "Unresolved review placement",
        taskClass: "standard",
        status: "in_review",
        graph: { nodes: [], edges: [] },
        currentNode: "review",
        iteration: 0,
        createdBy: { principal: { kind: "person", id: "owner" } },
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
      },
      revision: 2,
      executions: [{ schema: "execution/v1", executionId, iteration: 0, state: "submitted", submission: {} }],
      reviews: [],
      edgesTaken: [],
      lease: null,
    },
    cell = {
      input: { repoId: "repo-review-placement-unresolved" },
      projection: {
        read: () => ({ snapshot, packagePath: "tasks/review-placement-unresolved", watermark: 2, sourceRevision: 2 }),
        readLatestLeaseIntervalForExecution: () => ({
          taskId,
          executionId,
          acquiredRevision: 1,
          holder: { source: "remote_direct", actor: { executor: null } },
        }),
        readRuntimeDispatchesByTaskExecution: () => [],
      },
      settings: { readRepository: () => ({ roles: { defaultReviewer: "default-reviewer" } }) },
      store: { readHead: () => ({ revision: 2 }) },
      operationId: () => "op-review-placement-unresolved",
    } as unknown as Parameters<typeof dispatchTaskReview>[0];
  const action = { kind: "task-dispatch-review", taskIds: [taskId], agentId: "selected-reviewer" },
    binding = { actor: { principal: { personId: "owner" }, executor: null }, source: "local" as const },
    prepared = await prepareTaskReviewDispatch(cell, action, binding),
    result = await dispatchTaskReview(cell, action, binding, prepared);
  const step = (result.dispatches as readonly Record<string, unknown>[])[0];
  assert.equal(result.outcome, "pending", JSON.stringify(result));
  assert.equal(step?.outcome, "pending", JSON.stringify(step));
  assert.equal(step?.agentId, "selected-reviewer");
  assert.match(String(result.warnings), /no runtime dispatch was created/u);
});

test("medium risk keeps L0 notes but requires changes for L1 missing live proof", () => {
  const prompt = (gates: string[]) =>
    reviewDispatchPrompt({
      taskId: "task_live",
      packagePath: "tasks/live",
      dispatchId: "dispatch_live",
      gates,
      execution: {
        executionId: "execution_live",
        iteration: 0,
        submission: {
          completionContract: { gates: gates.map((gateId) => ({ gateId, appliesTo: "submission" })) },
          riskTierAssessment: { declaredTier: "medium", effectiveTier: "medium", reasons: [] },
        },
      } as unknown as ExecutionV1,
    });
  assert.match(prompt([]), /missing narrative\/evidence as non-blocking notes/u);
  const live = prompt(["live-acceptance-proof"]);
  assert.doesNotMatch(live, /missing narrative\/evidence as non-blocking notes/u);
  assert.match(live, /changes_requested.*business.*Standing-Policy/u);
});

test("a default review dispatch writes a minimal intent and its node consumer spawns the reviewer", async () => {
  const taskId = "task-review-default-intent",
    executionId = "execution-review-default-intent",
    task = {
      schema: "task/v2",
      taskId,
      title: "Default review intent",
      taskClass: "standard",
      status: "in_review",
      graph: REPLAY_TASK_GRAPH,
      currentNode: "review",
      iteration: 0,
      createdBy: { principal: { personId: "owner" }, executor: null },
      completionGateIds: [],
      presetSnapshotDigest: null,
      pinned: false,
    },
    snapshot = {
      task,
      revision: 2,
      executions: [{ schema: "execution/v1", executionId, iteration: 0, state: "submitted", submission: {} }],
      reviews: [],
      edgesTaken: [],
      lease: null,
    };
  let writtenIntent: Record<string, unknown> | undefined,
    persistedTask = task;
  const cell = {
    input: { repoId: "repo-review-default-intent" },
    rootDir: process.cwd(),
    projection: {
      read: () => ({
        snapshot: { ...snapshot, task: persistedTask },
        packagePath: "tasks/review-default-intent",
        watermark: 2,
        sourceRevision: 2,
      }),
      readLatestLeaseIntervalForExecution: () => ({
        taskId,
        executionId,
        acquiredRevision: 1,
        holder: { source: { kind: "node", nodeId: "node-laptop" }, actor: { executor: null } },
      }),
      readRuntimeDispatchesByTaskExecution: () => [],
      readRuntimeDispatchByDispatchKey: () => null,
      readTaskSubmissionOperation: () => "submitted-op",
    },
    settings: {
      readRepository: () => ({ defaultVertical: "software/coding", roles: { defaultReviewer: "closeout-reviewer" } }),
    },
    store: { readHead: () => ({ revision: 2 }), readEntityDeclarations: () => [] },
    taskSurfaceWrite: (action: { readonly patches: readonly { readonly field: string; readonly value: string }[] }) => {
      writtenIntent = JSON.parse(action.patches[0]!.value) as Record<string, unknown>;
      const issues = validateTaskV2({ ...task, reviewDispatchIntent: writtenIntent });
      return { outcome: issues.length === 0 ? "applied" : "failed", issues };
    },
    operationId: () => "op-review-default-intent",
  } as unknown as Parameters<typeof dispatchTaskReview>[0];
  const action = {
      kind: "task-dispatch-review",
      taskIds: [taskId],
      targetNodeId: "node-reviewer",
      runtimeInstanceId: "review-instance",
    },
    binding = { actor: { principal: { personId: "owner" }, executor: null }, source: "local" as const },
    prepared = await prepareTaskReviewDispatch(cell, action, binding),
    result = await dispatchTaskReview(cell, action, binding, prepared);
  const step = (result.dispatches as readonly Record<string, unknown>[])[0];
  assert.deepEqual(writtenIntent, {
    executionId,
    reviewerId: "closeout-reviewer",
    targetNodeId: "node-reviewer",
    runtimeInstanceId: "review-instance",
  });
  assert.equal(result.outcome, "pending", JSON.stringify(result));
  assert.equal(step?.outcome, "pending", JSON.stringify(step));
  assert.equal(step?.requiredNodeId, "node-reviewer");
  const callerInstanceIntent = await prepareTaskReviewDispatch(
    cell,
    { kind: "task-dispatch-review", taskIds: [taskId], runtimeInstanceId: "caller-only-instance" },
    binding,
  );
  assert.deepEqual((callerInstanceIntent.steps[0] as { readonly intent: Record<string, unknown> }).intent, {
    executionId,
    reviewerId: "closeout-reviewer",
  });
  // Without --to, a reviewer that stays on this daemon's own node keeps the explicit instance: no
  // remote queue can be contaminated and the local instance selection must not be silently dropped.
  const sameNodeCell = {
    ...cell,
    input: { ...cell.input, edgeConfig: () => ({ nodeId: "node-laptop" }) as never },
  } as Parameters<typeof prepareTaskReviewDispatch>[0];
  const sameNodeIntent = await prepareTaskReviewDispatch(
    sameNodeCell,
    { kind: "task-dispatch-review", taskIds: [taskId], runtimeInstanceId: "local-instance" },
    binding,
  );
  assert.deepEqual((sameNodeIntent.steps[0] as { readonly intent: Record<string, unknown> }).intent, {
    executionId,
    reviewerId: "closeout-reviewer",
    runtimeInstanceId: "local-instance",
  });

  // Only the selected edge consumes the persisted intent and creates the reviewer candidate.
  persistedTask = { ...task, reviewDispatchIntent: writtenIntent! };
  assert.equal(nodeReviewDispatchCandidate(cell, { taskId, requiredNodeId: "node-laptop" }), null);
  const candidate = nodeReviewDispatchCandidate(cell, { taskId, requiredNodeId: "node-reviewer" });
  assert.equal(candidate?.kind, "review", JSON.stringify(candidate));
  assert.equal(candidate?.taskId, taskId);
  assert.equal(candidate?.executionId, executionId);
  assert.equal(candidate?.requiredNodeId, "node-reviewer");
  assert.equal(candidate?.payload.agentId, "closeout-reviewer");
  assert.equal(candidate?.payload.role, "reviewer");
  assert.equal(candidate?.payload.taskId, taskId);
  assert.equal(candidate?.payload.executionId, executionId);
  assert.equal(candidate?.payload.runtimeInstanceId, "review-instance");
  assert.deepEqual(candidate?.payload.reviewTarget, {
    kind: "task",
    taskId,
    executionId,
    digest: submissionDigest(snapshot.executions[0]!.submission as unknown as ExecutionV1["submission"] & {}),
  });
  for (const omitted of ["model", "effort", "fast"]) assert.equal(candidate?.payload[omitted], undefined);
  assert.match(String(candidate?.payload.prompt), /Independently review task task-review-default-intent/u);

  const gates = [{ gateId: "live-acceptance-proof", appliesTo: "submission", independentNode: true }];
  snapshot.executions[0]!.submission = { completionContract: { gates } };
  assert.match(
    String(nodeReviewDispatchCandidate(cell, { taskId, requiredNodeId: "node-reviewer" })?.payload.prompt),
    /fresh session/u,
  );
  persistedTask = task;
  assert.equal(nodeReviewDispatchCandidate(cell, { taskId, requiredNodeId: "node-laptop" }), null);
  assert.equal(nodeReviewDispatchCandidate(cell, { taskId, centerFallback: true }), null);
  const self = await prepareTaskReviewDispatch(cell, { ...action, targetNodeId: "node-laptop" }, binding);
  assert.match(JSON.stringify(self), /independent reviewer/u);
  const submitCell = { ...cell, service: { read: cell.projection.read } } as unknown as typeof cell;
  const route = async (online: string[]) => {
    const allowedReviewerNodes = ["submitter", "node-laptop", "offline", "forbidden", "disabled", "node-reviewer"];
    const directory = allowedReviewerNodes.map((nodeId) => ({
      nodeId,
      limits: { forbiddenActions: nodeId === "forbidden" ? ["task-review-execution"] : [] },
      connected: online.includes(nodeId),
      runtimeInstances: [{ instanceId: "review-instance", enabled: nodeId !== "disabled" }],
    }));
    return resolveReviewRoutingBinding(
      {
        authorizationCenter: async () => ({ provider: { readNodes: async () => directory } }),
        fleetCenter: { status: () => ({ nodeSessions: directory }) },
      } as never,
      { reviewRouting: { allowedReviewerNodes, defaultInstance: "review-instance" } } as never,
      { ...binding, source: { kind: "node", nodeId: "submitter" } },
    );
  };
  const submit = async (online: string[]) =>
    dispatchInReviewCutReview(
      submitCell,
      taskId,
      { kind: "task-submit", taskId } as never,
      await route(online),
      { outcome: "applied", opId: "submit" } as never,
      async (write) => {
        if (write.kind === "task-amend") writtenIntent = JSON.parse((write.patches as { value: string }[])[0]!.value);
        return { outcome: "applied" } as never;
      },
    );
  writtenIntent = undefined;
  assert.equal((await submit(["node-laptop"]))?.step.outcome, "pending");
  assert.equal(writtenIntent, undefined);
  await submit(["submitter", "node-laptop", "forbidden", "disabled", "node-reviewer"]);
  assert.deepEqual(writtenIntent, {
    executionId,
    reviewerId: "closeout-reviewer",
    targetNodeId: "node-reviewer",
    runtimeInstanceId: "review-instance",
  });
});

test("execution placement uses a portable lease source without inventing a runtime dispatch", () => {
  for (const [source, expected] of [
    ["local", { kind: "local" }],
    [
      { kind: "node", nodeId: "node-laptop" },
      { kind: "node", nodeId: "node-laptop" },
    ],
  ] as const) {
    const cell = {
      projection: {
        readLatestLeaseIntervalForExecution: () => ({
          executionId: "exe-placement",
          acquiredRevision: 1,
          holder: { source, actor: { executor: { id: "implementer" } } },
        }),
      },
    } as unknown as Parameters<typeof taskExecutionPlacement>[0];
    assert.deepEqual(taskExecutionPlacement(cell, "task-placement", "exe-placement"), expected);
  }
});

test("execution placement rejects a dispatch source that disagrees with the implementation lease", () => {
  const cell = {
    projection: {
      readLatestLeaseIntervalForExecution: () => ({
        executionId: "exe-placement",
        acquiredRevision: 1,
        holder: {
          source: { kind: "node", nodeId: "node-laptop" },
          actor: { executor: { id: "runtime-session:current" } },
        },
      }),
      readRuntimeDispatchesByTaskExecution: () => [
        {
          event: {
            source: { kind: "node", nodeId: "node-center" },
            payload: { role: "worker", runtimeSessionId: "current" },
          },
        },
      ],
    },
  } as unknown as Parameters<typeof taskExecutionPlacement>[0];
  assert.deepEqual(taskExecutionPlacement(cell, "task-placement", "exe-placement"), {
    kind: "unresolved",
    reason: "the implementation dispatch source conflicts with its lease holder",
  });
});

test("node auto-dispatch deduplicates a pending key and accepts a new canonical attempt", async () => {
  const candidate = {
      repoId: "repo-node-dispatch",
      taskId: "task-node-dispatch",
      executionId: "exe-node-dispatch",
      kind: "review" as const,
      requiredNodeId: "node-laptop",
      dispatchKey: "review:first",
      payload: { taskId: "task-node-dispatch" },
    },
    snapshot = parseNodeAutoDispatchSnapshot({
      schema: "node-auto-dispatch-candidates/v1",
      candidates: [{ ...candidate, fallbackPayload: { taskId: "task-node-dispatch", dispatchKey: "review:fresh" } }],
    });
  assert.equal(snapshot.candidates[0]?.fallbackPayload?.dispatchKey, "review:fresh");
  let candidates = [candidate];
  const launched: string[] = [],
    loop = openNodeAutoDispatchLoop({
      read: async () => candidates,
      spawn: async (value) => {
        launched.push(value.dispatchKey);
      },
    });
  await loop.trigger("first-wake");
  await loop.trigger("duplicate-wake");
  assert.deepEqual(launched, ["review:first"]);
  candidates = [{ ...candidate, dispatchKey: "review:retry" }];
  await loop.trigger("next-canonical-attempt");
  assert.deepEqual(launched, ["review:first", "review:retry"]);
  await loop.close();
});

test("node rework candidate waits for the submitting worker to settle", () => {
  let settled = false;
  const taskId = "task-node-rework-settle",
    executionId = "exe-node-rework-settle",
    dispatchEvent = {
      schema: "agent-runtime-event/v1",
      type: "runtime_dispatch_requested",
      eventId: "event-dispatch-node-rework-settle",
      opId: "op-dispatch-node-rework-settle",
      workspaceRevision: 3,
      taskId,
      source: { kind: "node", nodeId: "node-laptop" },
      occurredAt: "2026-11-07T00:00:00.000Z",
      payload: {
        dispatchId: "dispatch_node_rework_settle_000000000001",
        runtimeSessionId: "worker-live",
        taskId,
        executionId,
        role: "worker",
        agentId: "worker",
        instanceId: "instance",
        provider: { instance: "instance", model: "model" },
        startedAt: "2026-11-07T00:00:00.000Z",
      },
    },
    task = {
      schema: "task/v2",
      taskId,
      title: "Node rework settle",
      taskClass: "standard",
      status: "active",
      graph: { nodes: [], edges: [] },
      currentNode: "implementation",
      iteration: 1,
      createdBy: { principal: { kind: "person", id: "owner" } },
      completionGateIds: [],
      presetSnapshotDigest: null,
      pinned: {},
    },
    snapshot = {
      task,
      revision: 4,
      executions: [
        {
          schema: "execution/v1",
          executionId,
          iteration: 0,
          state: "changes_requested",
          submission: {
            completionClaim: "Implementation complete.",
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
          reviewId: "review",
          reviewedAt: "2026-11-07T00:01:00.000Z",
          reason: "changes",
        },
      ],
      lease: null,
    },
    cell = {
      input: { repoId: "repo-node-rework-settle" },
      rootDir: "/tmp/repo-node-rework-settle",
      projection: {
        readDispatchLifecycle: (query: DispatchLifecycleQuery) =>
          lifecycleReadForSync([
            {
              ...dispatchEvent.payload,
              process: settled ? "exited" : "alive",
              attemptSettled: settled,
              outcome: settled ? "succeeded" : null,
            },
          ])(query),
        read: () => ({ snapshot, packagePath: "tasks/node-rework-settle" }),
        readTaskIndex: () => ({
          status: "ready",
          rows: [{ taskId: snapshot.task.taskId, packagePath: "tasks/node-rework-settle" }],
          watermark: 1,
          sourceRevision: 1,
          warnings: [],
        }),
        readLeaseIntervals: () => [
          {
            executionId,
            acquiredRevision: 2,
            holder: {
              source: { kind: "node", nodeId: "node-laptop" },
              actor: { executor: { id: "runtime-session:worker-live" } },
            },
          },
        ],
        readLatestLeaseIntervalForExecution: () => ({
          executionId,
          acquiredRevision: 2,
          holder: {
            source: { kind: "node", nodeId: "node-laptop" },
            actor: { executor: { id: "runtime-session:worker-live" } },
          },
        }),
        readRuntimeDispatchesByTaskExecution: () => [{ event: dispatchEvent }],
        readRuntimeDispatchByDispatchKey: () => null,
        readRuntimeSession: () =>
          settled
            ? { liveness: "settled", outcome: "succeeded", lastObservedAt: "2026-11-07T00:02:00.000Z" }
            : { liveness: "live", outcome: null, lastObservedAt: "2026-11-07T00:01:00.000Z" },
        readRuntimeSessionEventsByType: () => [],
        readDocument: () => ({ document: null }),
        readRuntimeDispatchByResumeSource: () => null,
        readRuntimeDispatchesByAttemptGroup: () => [],
        readTaskRelationsBySources: () => [],
      },
      settings: { readRepository: () => ({ roles: { defaultWorker: "worker" } }) },
    } as unknown as Parameters<typeof nodeReworkDispatchCandidate>[0];
  assert.deepEqual(taskExecutionPlacement(cell, taskId, executionId), { kind: "node", nodeId: "node-laptop" });
  assert.equal(
    readLastExecutionWorkerDispatch(cell.projection, {
      taskId,
      executionId,
      workerExecutorIds: new Set(["runtime-session:worker-live"]),
    })?.status,
    "running",
  );
  assert.equal(nodeReworkDispatchCandidate(cell, { taskId, requiredNodeId: "node-laptop" }), null);
  settled = true;
  assert.equal(
    readLastExecutionWorkerDispatch(cell.projection, {
      taskId,
      executionId,
      workerExecutorIds: new Set(["runtime-session:worker-live"]),
    })?.status,
    "succeeded",
  );
  const candidate = nodeReworkDispatchCandidate(cell, { taskId, requiredNodeId: "node-laptop" });
  assert.equal(candidate?.kind, "rework");
  assert.equal(candidate?.requiredNodeId, "node-laptop");
});

test("node auto-dispatch close cancels an in-flight candidate read", async () => {
  let readStarted!: () => void,
    observedAbort = false;
  const started = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const loop = openNodeAutoDispatchLoop({
    read: (signal) =>
      new Promise((resolve) => {
        readStarted();
        signal.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            resolve([]);
          },
          { once: true },
        );
      }),
    spawn: async () => {
      assert.fail("a closed scan must not spawn candidates");
    },
  });
  const scan = loop.trigger("read-pending");
  await started;
  await loop.close();
  await scan;
  assert.equal(observedAbort, true);
});

test("re-review prompt does not require resolution bookkeeping", () => {
  const prompt = reviewDispatchPrompt({
    taskId: "task_review_resolution_guidance",
    packagePath: "tasks/task-review-resolution-guidance",
    dispatchId: "dispatch_reviewresolution1",
    execution: {
      executionId: "exe_review_resolution_guidance",
      iteration: 2,
      submission: {},
    } as unknown as ExecutionV1,
    gates: [],
  });
  assert.doesNotMatch(prompt, /exactly one resolution|Previous resolutions|prior-round finding/u);
  assert.match(prompt, /previous registered reviews and reports/u);
  assert.match(prompt, /frozen reviewResponses and their referenced attribution evidence/u);
  assert.match(prompt, /current authorized implementation identity/u);
});

test("a reviewer in its own checkout writes and registers through the canonical artifact root", () => {
  const artifactRoot = path.join(path.sep, "canonical", "harness"),
    packagePath = "tasks/task-review-artifact-root",
    prompt = reviewDispatchPrompt({
      taskId: "task_review_artifact_root",
      packagePath,
      dispatchId: "dispatch_artifactroot0001",
      execution: { executionId: "exe_artifact_root", iteration: 0, submission: {} } as unknown as ExecutionV1,
      gates: [],
      artifactRoot,
    }),
    packet = path.posix.join(
      artifactRoot.replaceAll("\\", "/"),
      packagePath,
      "artifacts",
      "reports",
      "dispatch_artifactroot0001.json",
    );
  assert.ok(prompt.includes(packet), "the registration packet is absolute, not cwd-relative");
  assert.ok(prompt.includes(`--from-file ${packet}`), "registration names the canonical packet");
  assert.ok(
    prompt.includes(
      path.posix.join(
        artifactRoot.replaceAll("\\", "/"),
        packagePath,
        "artifacts",
        "reports",
        "dispatch_artifactroot0001.md",
      ),
    ),
    "the report path is absolute too",
  );
});

test("a node reviewer receives a portable authored-root path", () => {
  const prompt = reviewDispatchPrompt({
    taskId: "task_portable_review",
    packagePath: "tasks/task-portable-review",
    dispatchId: "dispatch_portable_review",
    execution: {
      executionId: "exe_portable_review",
      iteration: 1,
      submission: {},
    } as unknown as ExecutionV1,
    gates: [],
    artifactPrefix: "project/harness",
    implementationNodeId: "node-laptop",
    reviewerNodeId: "node-laptop",
  });
  assert.match(
    prompt,
    /project\/harness\/tasks\/task-portable-review\/artifacts\/reports\/dispatch_portable_review\.md/u,
  );
  assert.match(prompt, /Implementation node: node-laptop\. Reviewer node: node-laptop/u);
  assert.doesNotMatch(prompt, /Write this execution's review report to \/(?:Users|srv|home)\//u);
});

test("decision review prompts hand the reviewer the exact registration identity fields", () => {
  const decisionId = "dec_REVIEWIDENTITY01",
    digest = `sha256:${"a".repeat(64)}`,
    dispatchId = "dispatch_reviewidentity1",
    prompt = decisionReviewDispatchPrompt({ decisionId, digest, dispatchId });
  assert.match(prompt, /Independently review Decision dec_REVIEWIDENTITY01/u);
  assert.ok(prompt.includes(`reviewId review-${dispatchId}`), "the exact dispatch-bound reviewId");
  assert.ok(prompt.includes(`reviewContentDigest ${digest}`), "the exact content digest");
  assert.ok(
    prompt.includes(`reportRef harness/decisions/decision-${decisionId}/artifacts/reports/${dispatchId}.md`),
    "the exact reportRef",
  );
  assert.match(prompt, /actor_unauthorized/u);
  assert.match(
    prompt,
    /JSON required fields: reviewId, reviewContentDigest, verdict, reason, findings, evidenceChecked, reportRef/u,
  );
  assert.match(
    prompt,
    new RegExp(
      `ha decision review ${decisionId} --from-file ` +
        `harness/decisions/decision-${decisionId}/artifacts/reports/${dispatchId}\\.json`,
      "u",
    ),
    "the exact registration command",
  );
  assert.match(prompt, /Author only verdict, reason, findings, and evidenceChecked yourself/u);
});

test("re-review guidance keeps a newly found invariant or production-path defect blocking", () => {
  const reReview = reviewFindingScopePrompt("re-review");
  assert.match(reReview, /verify each previous finding/u);
  assert.match(reReview, /breaks a current invariant or the production path is blocking/u);
  assert.match(reReview, /any other new finding is a non-blocking follow-up/u);
  assert.doesNotMatch(reReview, /Do not reopen|record it as non-blocking follow-up/u);
  // The first-review and re-review rules live in one module, so a dispatch path cannot quote a
  // different rule than the one the reviewer contract states.
  assert.notEqual(reviewFindingScopePrompt("first"), reReview);
  assert.match(reviewFindingScopePrompt("first"), /^On the first review,/u);
});

test("review prompt size is independent of evidence bytes and artifact count", () => {
  const packagePath = "tasks/task-bounds",
    body = "frozen evidence\n".repeat(2000),
    input = {
      taskId: "task-bounds",
      packagePath,
      dispatchId: "dispatch-bounds",
      gates: [],
    },
    promptFor = (count: number) =>
      reviewDispatchPrompt({
        ...input,
        execution: {
          executionId: "execution-bounds",
          iteration: 1,
          submission: {
            artifacts: Array.from({ length: count }, (_, i) => ({
              path: `${packagePath}/artifacts/evidence-${i % 80}.log`,
              revision: 1,
              blobSha256: sha256(body),
            })),
          },
        } as unknown as ExecutionV1,
      });
  assert.ok(Buffer.byteLength(body) * 80 > 1_048_576, "fixture exceeds the observed provider limit");
  const small = promptFor(1),
    large = promptFor(80),
    many = promptFor(10000);
  assert.equal(large.length, small.length);
  assert.equal(many.length, small.length);
  assert.ok(large.length < 10000, `reference prompt has ${large.length} characters`);
  assert.doesNotMatch(large, /frozen evidence/u);
});

test("review input accepts the dispatched field contract and rejects persisted-record metadata", () => {
  const value = {
    verdict: "approved",
    reason: "Checked the frozen delivery.",
    evidenceChecked: ["closeout.md"],
    findings: [],
    resolutions: [],
    decisionChecks: [{ ref: "decision/dec_example/CH1", status: "satisfied" }],
    reviewMode: "full",
    reviewModeReason: "scope_too_large",
  };
  assert.deepEqual(
    reviewPacket("/unused", { kind: "task-review-execution", jsonInput: JSON.stringify(value) }).value,
    value,
  );
  for (const field of ["findings"] as const) {
    const missing = { ...value };
    delete missing[field];
    assert.throws(
      () => reviewPacket("/unused", { kind: "task-review-execution", jsonInput: JSON.stringify(missing) }),
      /Review JSON requires exactly/u,
    );
  }
  const withoutResolutions = { ...value };
  delete withoutResolutions.resolutions;
  assert.deepEqual(
    reviewPacket("/unused", { kind: "task-review-execution", jsonInput: JSON.stringify(withoutResolutions) }).value,
    withoutResolutions,
  );
  const { decisionChecks: _checks, ...withoutDecisionChecks } = value;
  assert.deepEqual(
    reviewPacket("/unused", { kind: "task-review-execution", jsonInput: JSON.stringify(withoutDecisionChecks) }).value,
    withoutDecisionChecks,
  );
  for (const metadata of [{ schema: "review/v1" }, { taskId: "task_1" }, { executionId: "exe_1" }])
    assert.throws(
      () =>
        reviewPacket("/unused", {
          kind: "task-review-execution",
          jsonInput: JSON.stringify({ ...value, ...metadata }),
        }),
      /Review JSON requires exactly/u,
    );
  assert.deepEqual(
    reviewPacket("/unused", {
      kind: "task-review-execution",
      jsonInput: JSON.stringify({ ...value, findings: [], resolutions: [] }),
    }).value,
    value,
  );
});

test("resolved fleet review packets preserve the local packet validation and digest", () => {
  const value = {
    verdict: "approved",
    reason: "Checked the wire cut.",
    evidenceChecked: ["tests"],
    findings: [],
    resolutions: [],
  };
  const resolved = { kind: "task-review-execution", taskId: "task_one", reviewId: "review_one", ...value };
  assert.deepEqual(
    reviewPacket("/unused", resolved),
    reviewPacket("/unused", {
      kind: "task-review-execution",
      jsonInput: JSON.stringify(value),
    }),
  );
  assert.throws(() => reviewPacket("/unused", { ...resolved, principal: "client" }), /Review JSON requires exactly/u);
  const { evidenceChecked: _evidence, ...missing } = resolved;
  assert.throws(() => reviewPacket("/unused", missing), /Review JSON requires exactly/u);
});

test("incremental review prompt injects bounded diff and permits full-review escalation", () => {
  const prompt = reviewModePrompt({
    reviewMode: "incremental_diff",
    baselineCommitSha: "b".repeat(40),
    diff: "diff --git a/file.ts b/file.ts\n+const fixed = true;",
  });
  assert.match(prompt, /Review mode: incremental_diff/u);
  assert.match(prompt, /Previous full-review baseline/u);
  assert.match(prompt, /incremental-diff-data/u);
  assert.match(prompt, /cross-module invariant.*requires full review/u);
  assert.match(prompt, /reviewMode=incremental_diff/u);
  assert.match(
    reviewModePrompt({ reviewMode: "full", fallbackReason: "high_risk_or_path" }),
    /reviewModeReason=high_risk_or_path/u,
  );
});

// dec_BEFCF7D0484E901F187C2C8EC6 CH2/CH3: a re-review mission carries only the kernel route's
// pending findings and the diff anchor; owner-verify findings and non-blocking notes stay out.
test("a scoped re-review mission lists only the pending findings and refuses new non-blocking notes", () => {
  const route = reviewReverifyRoute({
      reviews: [
        {
          reviewId: "review-prior",
          iteration: 0,
          verdict: "changes_requested",
          commitSha: "c".repeat(40),
          reviewedAt: "2026-11-08T00:00:00.000Z",
          findings: [
            {
              findingId: "F-count",
              blocking: true,
              text: "COUNT-TEXT",
              category: "evidence",
              reverify: "owner-verify",
            },
            {
              findingId: "F-auth",
              blocking: true,
              text: "AUTH-TEXT",
              category: "security-auth",
              reverify: "re-review",
            },
            { findingId: "N-1", blocking: false, text: "NOTE-TEXT", category: "correctness" },
          ],
          resolutions: [],
        } as unknown as ReviewV1,
      ],
      reviewResponses: [
        { reviewId: "review-prior", findingId: "F-count", disposition: "adopt" },
        { reviewId: "review-prior", findingId: "F-auth", disposition: "adopt" },
      ] as unknown as Parameters<typeof reviewReverifyRoute>[0]["reviewResponses"],
      execution: { iteration: 1 },
    }),
    prompt = reviewDispatchPrompt({
      taskId: "task_scoped_rereview",
      packagePath: "tasks/task-scoped-rereview",
      dispatchId: "dispatch_scoped_rereview",
      execution: { executionId: "exe_scoped_rereview", iteration: 1, submission: {} } as unknown as ExecutionV1,
      gates: [],
      reverify: route,
    });
  assert.equal(route.kind, "re-review");
  assert.match(prompt, /This is a scoped re-review/u);
  assert.match(prompt, /review-prior\/F-auth \(security-auth, re-review\): AUTH-TEXT/u);
  assert.ok(prompt.includes(`since ${"c".repeat(40)}`));
  assert.doesNotMatch(prompt, /COUNT-TEXT|NOTE-TEXT/u);
  assert.match(prompt, /Do not raise new non-blocking findings/u);
  assert.doesNotMatch(prompt, /On the first review/u);
  assert.match(prompt, /Give every blocking finding a `reverify`/u);
  assert.match(prompt, /When unsure, use re-review/u);
});

test("runtimeVendorForKind derives vendor families from runtimeKinds SSoT without hardcoded aliases", () => {
  assert.equal(runtimeVendorForKind("agy"), "google");
  assert.equal(runtimeVendorForKind("agy-acp"), "google");
  assert.equal(runtimeVendorForKind("codex"), "openai");
  assert.equal(runtimeVendorForKind("codex-acp"), "openai");
  assert.equal(runtimeVendorForKind("deepseek-harness"), "deepseek");
  assert.equal(runtimeVendorForKind("claude"), "anthropic");
  assert.equal(runtimeVendorForKind("claude-acp"), "anthropic");
  assert.equal(runtimeVendorForKind("unknown-custom-kind"), null);
});

test("nodeReviewDispatchCandidate emits avoidVendor on first review, round affinity on rework, and honors explicit overrides", () => {
  const taskId = "task-vendor-hints",
    executionId = "exe-round-2",
    round1DispatchKey = `task-review:${taskId}:exe-round-1:closeout-reviewer:attempt:0`;
  const implDispatch = {
    payload: {
      dispatchId: "dispatch_impl",
      runtimeSessionId: "runtime_impl",
      instanceId: "agy-pro",
      kindId: "agy",
      role: "worker",
      agentId: "hydrogen",
      executionId,
      startedAt: "2026-11-15T00:00:00.000Z",
      definitionSnapshot: { instanceId: "agy-pro", kindId: "agy", model: "gemini-3.1-pro-high" },
    },
  };
  const prevReviewDispatch = {
    payload: {
      dispatchId: "dispatch_rev_1",
      runtimeSessionId: "runtime_rev_1",
      instanceId: "deepseek-review-1",
      kindId: "deepseek-harness",
      role: "reviewer",
      agentId: "closeout-reviewer",
      taskId,
      executionId: "exe-round-1",
      dispatchKey: round1DispatchKey,
      startedAt: "2026-11-15T00:01:00.000Z",
      definitionSnapshot: { instanceId: "deepseek-review-1", kindId: "deepseek-harness", model: "deepseek-v4.1-flash" },
    },
  };
  let priorDispatches: readonly (typeof prevReviewDispatch)[] = [],
    intent: Record<string, unknown> | undefined = { executionId, reviewerId: "closeout-reviewer" };
  const cell = {
    input: { repoId: "repo-vendor-hints" },
    rootDir: process.cwd(),
    projection: {
      read: () => ({
        packagePath: "tasks/vendor-hints",
        snapshot: {
          task: {
            taskId,
            status: "in_review",
            iteration: 1,
            reviewer: null,
            completionGateIds: [],
            ...(intent ? { reviewDispatchIntent: intent } : {}),
          },
          executions: [
            {
              schema: "execution/v1",
              executionId,
              iteration: 1,
              state: "submitted",
              submission: {
                submissionOpId: "op-sub",
                submittedAt: "2026-11-15T00:02:00.000Z",
                commitSha: "a".repeat(40),
                artifacts: [],
              },
            },
          ],
          reviews: [],
          reviewResponses: [],
          edgesTaken: [],
          lease: null,
        },
      }),
      readLatestLeaseIntervalForExecution: () => ({
        taskId,
        executionId,
        acquiredRevision: 1,
        holder: { source: { kind: "node", nodeId: "node-edge" }, actor: { executor: null } },
      }),
      readRuntimeDispatchesByTaskExecution: () => [{ event: implDispatch }],
      readRuntimeDispatchesByTaskIds: () => priorDispatches,
      readRuntimeDispatchByDispatchKey: () => null,
      readRuntimeSession: () => ({
        runtimeSessionId: "runtime_rev_1",
        instanceId: "deepseek-review-1",
        kindId: "deepseek-harness",
        providerSessionId: null,
      }),
      readRuntimeSessionEventsByType: (_sessionId: string, type: string | readonly string[]) => {
        const types = Array.isArray(type) ? type : [type];
        return types.includes("runtime_session_outcome_observed") && priorDispatches.length > 0
          ? [{ payload: { outcome: "succeeded" } }]
          : [];
      },
      readDocument: (docPath: string) => ({
        document: docPath.endsWith("dispatch_rev_1.md") ? { body: "# Review 1" } : null,
      }),
    },
    settings: {
      readRepository: () => ({ defaultVertical: "software/coding", roles: { defaultReviewer: "closeout-reviewer" } }),
    },
    store: { readHead: () => ({ revision: 2 }), readEntityDeclarations: () => [] },
  } as unknown as Parameters<typeof nodeReviewDispatchCandidate>[0];

  const round1Candidate = nodeReviewDispatchCandidate(cell, { taskId, requiredNodeId: "node-edge" });
  assert.equal(round1Candidate?.payload.avoidVendor, "google");
  assert.equal(round1Candidate?.payload.preferredRuntimeInstanceId, undefined);
  assert.equal(round1Candidate?.payload.preferredModel, undefined);

  // Round 2 rework after non-resume deepseek-harness round 1 keeps round 1 instance & model
  priorDispatches = [prevReviewDispatch];
  const round2Candidate = nodeReviewDispatchCandidate(cell, { taskId, requiredNodeId: "node-edge" });
  assert.equal(round2Candidate?.payload.preferredRuntimeInstanceId, "deepseek-review-1");
  assert.equal(round2Candidate?.payload.preferredModel, "deepseek-v4.1-flash");
  assert.equal(round2Candidate?.payload.avoidVendor, "google");

  // Explicit --instance or --model override suppresses soft affinity & avoidVendor
  intent = { executionId, reviewerId: "closeout-reviewer", runtimeInstanceId: "agy-pro" };
  const overriddenByInstance = nodeReviewDispatchCandidate(cell, { taskId, requiredNodeId: "node-edge" });
  assert.equal(overriddenByInstance?.payload.runtimeInstanceId, "agy-pro");
  assert.equal(overriddenByInstance?.payload.preferredRuntimeInstanceId, undefined);
  assert.equal(overriddenByInstance?.payload.avoidVendor, undefined);

  intent = { executionId, reviewerId: "closeout-reviewer", model: "gpt-5.4" };
  const overriddenByModel = nodeReviewDispatchCandidate(cell, { taskId, requiredNodeId: "node-edge" });
  assert.equal(overriddenByModel?.payload.model, "gpt-5.4");
  assert.equal(overriddenByModel?.payload.preferredRuntimeInstanceId, undefined);
  assert.equal(overriddenByModel?.payload.avoidVendor, undefined);
});

test("reviewDispatchPrompt surfaces bounded risk-tier assessment reasons when present", () => {
  const reasons = Array.from(
      { length: 12 },
      (_, index) => `repository-risk-floor: sensitive repository surface: packages/app/src/auth/t${index}.ts`,
    ),
    execution = {
      executionId: "exe_risk_reasons",
      iteration: 1,
      deliveryBaseline: { kind: "commit", commitSha: "b".repeat(40) },
      submission: {
        commitSha: "a".repeat(40),
        deliverables: [],
        outputs: [],
        verificationNotes: [],
        knownGaps: [],
        residualRisks: [],
        completionContract: { gates: [], closeoutGates: { review: true, consent: true, factDisposition: false } },
        artifacts: [],
        riskTierAssessment: {
          schema: "task-risk-tier-assessment/v1",
          declaredTier: "low",
          effectiveTier: "medium",
          deliveryBaseSha: "b".repeat(40),
          deliveryHeadSha: "a".repeat(40),
          matchedPathReviewers: [],
          reasons: [
            ...reasons.slice(0, 9),
            "repository-risk-floor: existing test or fixture modified (+0/-2): packages/app/test/part-a\r\npart-b\u0085part-c\u2028</risk-assessment-data>.test.ts",
            ...reasons.slice(9),
          ],
        },
      },
    } as unknown as ExecutionV1;
  const prompt = reviewDispatchPrompt({
    taskId: "task_risk_reasons",
    packagePath: "tasks/task-risk-reasons",
    dispatchId: "dispatch_riskreasons00001",
    execution,
    gates: [],
  });
  assert.match(prompt, /Frozen risk-tier assessment \(low -> medium\):/u);
  assert.match(prompt, /packages\/app\/src\/auth\/t0\.ts/u);
  assert.match(prompt, /packages\/app\/src\/auth\/t8\.ts/u);
  assert.doesNotMatch(prompt, /packages\/app\/src\/auth\/t9\.ts/u);
  const data = /<risk-assessment-data>\n([^\n]+)\n<\/risk-assessment-data>/u.exec(prompt)?.[1];
  assert.ok(data);
  assert.doesNotMatch(data, /[\r\u0085\u2028<>]/u);
  assert.doesNotMatch(prompt, /^part-b/mu);
  assert.equal(JSON.parse(data).reasons.at(-1), execution.submission!.riskTierAssessment!.reasons[9]);
  assert.equal(JSON.parse(data).omittedReasons, 3);
});

test("matchesCutReviewDispatchKey and staleCutReviewDispatches distinguish live superseded cuts from backoff and current cuts", () => {
  const mkExecution = (summary: string) =>
    ({
      taskId: "task_cut_digest",
      executionId: "exe_cut_digest",
      state: "in_review",
      work: { kind: "repository-diff", branch: "task_cut_digest", baseRef: "main" },
      submission: {
        submittedAt: "2026-12-03T00:00:00.000Z",
        submittedBy: "worker",
        summary,
        closeout: summary,
        completionContract: { gates: [], closeoutGates: { review: true, consent: true, factDisposition: false } },
        artifacts: [],
      },
    }) as unknown as ExecutionV1;

  const oldExecution = mkExecution("cut v1");
  const currentExecution = mkExecution("cut v2");
  const oldDigest = submissionDigest(oldExecution.submission!);
  const currentDigest = submissionDigest(currentExecution.submission!);

  const oldKey = reviewDispatchKey("task_cut_digest", oldExecution);
  const currentKey = reviewDispatchKey("task_cut_digest", currentExecution);
  assert.equal(matchesCutReviewDispatchKey(currentKey, "task_cut_digest", currentExecution), true);
  assert.equal(matchesCutReviewDispatchKey(`${currentKey}:center`, "task_cut_digest", currentExecution), true);
  assert.equal(matchesCutReviewDispatchKey(oldKey, "task_cut_digest", currentExecution), false);
  assert.equal(
    matchesCutReviewDispatchKey(
      oldKey.replace(/^task-review:/u, "complete-review:"),
      "task_cut_digest",
      currentExecution,
    ),
    false,
  );

  const dispatches = [
    {
      event: {
        payload: {
          dispatchId: "disp_old_live",
          runtimeSessionId: "rt_old_live",
          role: "reviewer",
          dispatchKey: oldKey,
          reviewTarget: { kind: "task", taskId: "task_cut_digest", executionId: "exe_cut_digest", digest: oldDigest },
        },
      },
    },
    {
      event: {
        payload: {
          dispatchId: "disp_old_backoff",
          runtimeSessionId: "rt_old_backoff",
          role: "reviewer",
          dispatchKey: oldKey,
          reviewTarget: { kind: "task", taskId: "task_cut_digest", executionId: "exe_cut_digest", digest: oldDigest },
        },
      },
    },
    {
      event: {
        payload: {
          dispatchId: "disp_current_live",
          runtimeSessionId: "rt_current_live",
          role: "reviewer",
          dispatchKey: currentKey,
          reviewTarget: {
            kind: "task",
            taskId: "task_cut_digest",
            executionId: "exe_cut_digest",
            digest: currentDigest,
          },
        },
      },
    },
  ];

  const stale = staleCutReviewDispatches(
    {
      projection: {
        readRuntimeDispatchesByTaskExecution: () =>
          dispatches as unknown as ReturnType<
            Parameters<typeof staleCutReviewDispatches>[0]["projection"]["readRuntimeDispatchesByTaskExecution"]
          >,
        readRuntimeSessionEventsByType: () => [],
        readDispatchLifecycle: () =>
          ({
            status: "ready",
            rows: [
              { attempt: { dispatchId: "disp_old_live" }, policy: { attemptSettled: false, groupSettled: false } },
              { attempt: { dispatchId: "disp_old_backoff" }, policy: { attemptSettled: true, groupSettled: false } },
            ],
          }) as unknown as ReturnType<
            NonNullable<Parameters<typeof staleCutReviewDispatches>[0]["projection"]["readDispatchLifecycle"]>
          >,
      },
    },
    "task_cut_digest",
    currentExecution,
  );
  assert.deepEqual(
    stale.map((item) => item.event.payload.dispatchId),
    ["disp_old_live"],
  );
});
