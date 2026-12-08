// harness-test-tier: contract
import type { RepoCellApiContext } from "../src/daemon-host/repo-cell-types.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { bindWriterGenerationToken, type LeaseV1, type RuntimeSession } from "@harness-anything/kernel";
import { createRepoCellApi } from "../src/daemon-host/repo-cell-api.ts";
import { failed } from "../src/daemon-host/repo-cell-settlement.ts";
import { provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";

provisionPolicyTestRepository("repository");

const now = "2026-09-03T12:00:00.000Z";
const taskId = "task-runtime-first-write";
const executionId = "exec-runtime-first-write";
const runtimeSessionId = "runtime-first-write";
const runtimeActor = {
  principal: { personId: "person-runtime-owner" },
  executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
} as const;
const runtimeSession: RuntimeSession = {
  runtimeSessionId,
  instanceId: "runtime-instance",
  installationId: "runtime-installation",
  kindId: "codex",
  definitionSnapshotRef: "sha256:runtime-definition",
  providerSessionId: "provider-session",
  transcriptRef: "transcript:provider-session",
  launchGeneration: 1,
  liveness: "live",
  attachable: true,
  taskBindings: [
    {
      taskId,
      executionId,
      providerSessionId: "provider-session",
      transcriptRef: "transcript:provider-session",
      boundAt: now,
    },
  ],
  outcome: null,
  exitCode: null,
  resultRef: null,
  lastObservedAt: now,
};
const lease: LeaseV1 = {
  schema: "lease/v1",
  taskId,
  executionId,
  actor: runtimeActor,
  source: "local",
  phase: "held",
  expiresAt: "2026-09-03T13:00:00.000Z",
  ttlMs: 3_600_000,
  version: 1,
};
const binding: RepoCellBinding = withPolicyGroup(
  {
    actor: { principal: runtimeActor.principal, executor: null },
    source: "local",
    authorizationBindingMode: "declared",
  },
  "admin",
);
const action = {
  kind: "task-artifact-add",
  taskId,
  source: "report.md",
  destination: "reports/report.md",
  executor: runtimeActor.executor,
} as const;

test("the queued edge consent command preserves the returned refusal without inventing its scope", async (t) => {
  const context = contextFor(
      Promise.resolve(),
      () => null,
      () => null,
    ),
    action = { kind: "task-review-consent", taskId, executionId, reviewId: "review-approved" },
    source = { kind: "node", nodeId: "edge-one" } as const,
    cause = "This cut requires the center writer.",
    diagnostic = { kind: "failure", code: "execution_scope_mismatch" } as const;
  for (const initial of [{}, { rejectionExplanation: cause, diagnostic }]) {
    const receipt = await createRepoCellApi({
      ...context,
      store: { ...context.store, appendRejection: () => context.store.readCommandOutcome("op-runtime-first-write")! },
      executeAction: async () => ({
        outcome: "op_rejected",
        opId: "op-consent-scope",
        code: "execution_scope_mismatch",
        ...initial,
      }),
    }).run(action, { ...binding, source });
    t.diagnostic(JSON.stringify(receipt));
    assert.equal(receipt.code, "execution_scope_mismatch");
    assert.deepEqual(receipt.diagnostic, "diagnostic" in initial ? initial.diagnostic : undefined);
    if ("rejectionExplanation" in initial) assert.equal(receipt.rejectionExplanation, initial.rejectionExplanation);
    else assert.doesNotMatch(String(receipt.rejectionExplanation), /center machine|on the center|source=local/u);
    assert.deepEqual(receipt.nextActions, []);
  }
});

test("runtime write authority follows its current lease after a new iteration", async (t) => {
  const nextExecutionId = "exec-runtime-next-iteration";
  for (const nextAction of [
    { kind: "doc-submit", taskId },
    { kind: "task-submit", taskId, executionId: nextExecutionId },
    { kind: "task-release", taskId, reason: "finished" },
  ] as const) {
    await t.test(nextAction.kind, async () => {
      const receipt = await createRepoCellApi(
        contextFor(
          Promise.resolve(),
          () => runtimeSession,
          () => ({ ...lease, executionId: nextExecutionId }),
        ),
      ).run({ ...nextAction, executor: runtimeActor.executor }, binding);
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    });
  }
});

test("task membership does not grant a runtime the coordinator lease", async () => {
  const receipt = await createRepoCellApi(
    contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => ({ ...lease, actor: { principal: runtimeActor.principal, executor: null } }),
    ),
  ).run(action, binding);
  assert.equal(receipt.code, "executor_binding_invalid", JSON.stringify(receipt));
});

test("ordinary writes reject absent, released and other-runtime leases", async () => {
  for (const current of [
    null,
    { ...lease, phase: "released" as const },
    {
      ...lease,
      actor: { ...runtimeActor, executor: { kind: "agent" as const, id: "runtime-session:new-holder" } },
    },
  ]) {
    const receipt = await createRepoCellApi(
      contextFor(
        Promise.resolve(),
        () => runtimeSession,
        () => current,
      ),
    ).run(action, binding);
    assert.equal(receipt.code, "executor_binding_invalid", JSON.stringify(receipt));
  }
});

test("post-submit claimant writes name the frozen cut, not the claimant's own executor id", async () => {
  for (const postSubmit of [
    { kind: "doc-submit", taskId },
    { kind: "fact-record", taskId },
  ] as const) {
    const receipt = await createRepoCellApi(
      contextFor(
        Promise.resolve(),
        () => runtimeSession,
        () => ({ ...lease, phase: "released" as const }),
        () => "submitted",
      ),
    ).run({ ...postSubmit, executor: runtimeActor.executor }, binding);

    assert.equal(receipt.outcome, "op_rejected");
    assert.equal(receipt.code, "executor_binding_invalid");
    assert.equal(receipt.diagnostic?.actual, `agent:${runtimeActor.executor.id}`);
    const expectation = String(receipt.diagnostic?.expectation);
    assert.match(expectation, /is frozen/u);
    assert.match(expectation, /a changes_requested review verdict returns the cut for rework/u);
    assert.ok(
      !expectation.includes(`agent:${runtimeActor.executor.id}`),
      `expectation must not echo the claimant's executor id: ${expectation}`,
    );
  }
});

test("a released lease on an unsubmitted round points at reacquisition, not the executor identity", async () => {
  const receipt = await createRepoCellApi(
    contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => ({ ...lease, phase: "released" as const }),
      () => "active",
    ),
  ).run({ kind: "doc-submit", taskId, executor: runtimeActor.executor }, binding);

  assert.equal(receipt.code, "executor_binding_invalid");
  const expectation = String(receipt.diagnostic?.expectation);
  assert.match(expectation, new RegExp(`is released.*ha task start ${taskId}`));
  assert.ok(!expectation.includes(`agent:${runtimeActor.executor.id}`), expectation);
});

test("a taskless post-submit claimant write still names the frozen round of its only binding", async () => {
  const receipt = await createRepoCellApi(
    contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => ({ ...lease, phase: "released" as const }),
      () => "submitted",
    ),
  ).run({ kind: "fact-record", executor: runtimeActor.executor }, binding);

  assert.equal(receipt.code, "executor_binding_invalid");
  const expectation = String(receipt.diagnostic?.expectation);
  assert.match(expectation, new RegExp(`task ${taskId}.*is frozen`));
  assert.match(expectation, /a changes_requested review verdict returns the cut for rework/u);
  assert.ok(!expectation.includes(`agent:${runtimeActor.executor.id}`), expectation);
});

test("lease acquisition reaches lifecycle admission without a stored execution target", async () => {
  for (const phase of ["released", "orphaned"] as const) {
    const receipt = await createRepoCellApi(
      contextFor(
        Promise.resolve(),
        () => runtimeSession,
        () => ({ ...lease, phase }),
      ),
    ).run({ kind: "task-start", taskId, executionId: "exec-next-round", executor: runtimeActor.executor }, binding);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  }
});

test("wrong execution diagnostics show both execution ids", async () => {
  const receipt = await createRepoCellApi(
    contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => lease,
    ),
  ).run({ kind: "task-submit", taskId, executionId: "exec-stale", executor: runtimeActor.executor }, binding);
  assert.equal(receipt.code, "executor_binding_invalid");
  assert.equal(receipt.diagnostic?.field, "executionId");
  assert.equal(receipt.diagnostic?.actual, "exec-stale");
  assert.match(String(receipt.diagnostic?.expectation), new RegExp(executionId));
});

test("executor binding waits for the preceding writer cut that binds the runtime session", async () => {
  let projectedSession: RuntimeSession | null = null,
    projectedLease: LeaseV1 | null = null;
  const precedingWrite = Promise.resolve().then(() => {
      projectedSession = runtimeSession;
      projectedLease = lease;
    }),
    context = contextFor(
      precedingWrite,
      () => projectedSession,
      () => projectedLease,
    ),
    receipt = await createRepoCellApi(context).run(action, binding);

  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  assert.deepEqual(context.observedActor, runtimeActor);
});

test("task submit accepts a pre-launch Task/Execution binding before provider enrichment", async () => {
  const preLaunchSession: RuntimeSession = {
      ...runtimeSession,
      providerSessionId: null,
      transcriptRef: null,
      taskBindings: [
        {
          taskId,
          executionId,
          providerSessionId: null,
          transcriptRef: null,
          boundAt: now,
        },
      ],
    },
    submit = { kind: "task-submit", taskId, executionId, executor: runtimeActor.executor } as const,
    accepted = await createRepoCellApi(
      contextFor(
        Promise.resolve(),
        () => preLaunchSession,
        () => lease,
      ),
    ).run(submit, binding);
  assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));

  for (const [name, claimedSession, claimedLease, claimedExecution] of [
    [
      "another RuntimeSession",
      { ...preLaunchSession, runtimeSessionId: "unrelated-runtime", taskBindings: [] },
      lease,
      executionId,
    ],
    ["another execution", preLaunchSession, lease, "exec-unrelated"],
  ] as const) {
    const receipt = await createRepoCellApi(
      contextFor(
        Promise.resolve(),
        () => claimedSession,
        () => claimedLease,
      ),
    ).run(
      {
        ...submit,
        executionId: claimedExecution,
        executor:
          name === "another RuntimeSession"
            ? { kind: "agent", id: "runtime-session:unrelated-runtime" }
            : submit.executor,
      },
      binding,
    );
    assert.equal(receipt.code, "executor_binding_invalid", name);
  }
});

test("executor binding rejection names the claimed and held executors", async (testContext) => {
  const context = contextFor(
      Promise.resolve(),
      () => null,
      () => lease,
    ),
    receipt = await createRepoCellApi(context).run(
      { ...action, executor: { kind: "agent", id: "runtime-session:unrelated-runtime" } },
      binding,
    );

  assert.equal(receipt.outcome, "op_rejected");
  assert.equal(receipt.code, "executor_binding_invalid");
  assert.deepEqual(receipt.diagnostic, {
    kind: "validation",
    entity: `task ${taskId} execution ${executionId}`,
    field: "executor",
    actual: "agent:runtime-session:unrelated-runtime",
    expectation:
      `Expected agent:${runtimeActor.executor.id} from the held execution lease; run from that executor, then retry ` +
      `ha task artifact add ${taskId} --source <path> --destination <workspace-relative-artifact-path>`,
  });
  testContext.diagnostic(`executor_binding_invalid receipt=${JSON.stringify(receipt)}`);
  assert.equal(context.observedActor, null);
});

test("matching executor diagnostics name principal and write source mismatches", async (t) => {
  await t.test("principal", async () => {
    const receipt = await createRepoCellApi(
      contextFor(
        Promise.resolve(),
        () => runtimeSession,
        () => ({
          ...lease,
          actor: { ...lease.actor, principal: { personId: "person-other-owner" } },
        }),
      ),
    ).run(action, binding);

    assert.equal(receipt.code, "executor_binding_invalid");
    assert.equal(receipt.diagnostic?.field, "principal");
    assert.equal(receipt.diagnostic?.actual, runtimeActor.principal.personId);
    assert.match(String(receipt.diagnostic?.expectation), /person-other-owner/u);
    assert.doesNotMatch(
      String(receipt.diagnostic?.expectation),
      new RegExp(`Expected agent:${runtimeActor.executor.id}`),
    );
  });

  await t.test("write source", async () => {
    const receipt = await createRepoCellApi(
      contextFor(
        Promise.resolve(),
        () => runtimeSession,
        () => ({ ...lease, source: "remote_direct" as const }),
      ),
    ).run(action, binding);

    assert.equal(receipt.code, "executor_binding_invalid");
    assert.equal(receipt.diagnostic?.field, "source");
    assert.equal(receipt.diagnostic?.actual, '"local"');
    assert.match(String(receipt.diagnostic?.expectation), /"remote_direct"/u);
    assert.doesNotMatch(
      String(receipt.diagnostic?.expectation),
      new RegExp(`Expected agent:${runtimeActor.executor.id}`),
    );
  });
});

test("missing session binding diagnostics name the required private delegation", async () => {
  const unbound = { ...runtimeSession, taskBindings: [] },
    receipt = await createRepoCellApi(
      contextFor(
        Promise.resolve(),
        () => unbound,
        () => lease,
      ),
    ).run({ kind: "task-submit", taskId, executionId, executor: runtimeActor.executor }, binding);
  assert.equal(receipt.code, "executor_binding_invalid");
  assert.match(String(receipt.diagnostic?.expectation), /No DelegatedExecutionToken.*ha people delegate/u);
  assert.doesNotMatch(String(receipt.diagnostic?.expectation), /Expected agent:runtime-session/u);
});

test("package basename diagnostics name the canonical task id and retry command", async () => {
  const packageBasename = `${taskId}-runtime-first-write`,
    context = contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => lease,
    ),
    receipt = await createRepoCellApi(context).run(
      {
        ...action,
        taskId: packageBasename,
        executor: runtimeActor.executor,
      },
      binding,
    );

  assert.equal(receipt.outcome, "op_rejected");
  assert.equal(receipt.code, "executor_binding_invalid");
  assert.deepEqual(receipt.diagnostic, {
    kind: "validation",
    entity: `task ${packageBasename} execution ${executionId}`,
    field: "taskId",
    actual: packageBasename,
    expectation:
      `The supplied taskId matches the bound package basename; use canonical taskId ${taskId}, then retry ` +
      `ha task artifact add ${taskId} --source <path> --destination <workspace-relative-artifact-path>`,
  });
  assert.equal(context.observedActor, null);
  const retried = await createRepoCellApi(context).run(action, binding);
  assert.equal(retried.outcome, "applied", JSON.stringify(retried));
  assert.deepEqual(context.observedActor, runtimeActor);
});

test("a reviewer bound to an earlier execution receives a reviewer redispatch command", async () => {
  const nextExecutionId = "exec-runtime-second-round",
    nextRuntimeActor = {
      principal: runtimeActor.principal,
      executor: { kind: "agent" as const, id: "runtime-session:second-round-runtime" },
    },
    context = contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => ({ ...lease, executionId: nextExecutionId, actor: nextRuntimeActor }),
    ),
    receipt = await createRepoCellApi(context).run(
      {
        kind: "task-review-execution",
        taskId,
        executionId: nextExecutionId,
        reviewId: "review-second-round",
        fromFile: "review.json",
        executor: runtimeActor.executor,
      },
      binding,
    );

  assert.equal(receipt.outcome, "op_rejected");
  assert.equal(receipt.code, "executor_binding_invalid");
  assert.deepEqual(receipt.diagnostic, {
    kind: "validation",
    entity: `task ${taskId} execution ${nextExecutionId}`,
    field: "executor",
    actual: `agent:${runtimeActor.executor.id}`,
    expectation:
      `Expected a reviewer RuntimeSession bound to execution ${nextExecutionId}; run ` +
      `ha task dispatch-review ${taskId} --agent <reviewer-agent-id>, then retry ` +
      `the ha task review execution command`,
  });
  assert.equal(context.observedActor, null);
});

test("an executor-claimed write verifies its claim inside its one publication turn", async () => {
  const valid = contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => lease,
    ),
    applied = createRepoCellApi(valid).run(action, binding);
  assert.equal(valid.tailAssignments, 1);
  assert.equal((await applied).outcome, "applied");
  assert.equal(valid.tailAssignments, 1);
  assert.deepEqual(valid.observedActor, runtimeActor);

  const invalid = contextFor(
      Promise.resolve(),
      () => null,
      () => lease,
    ),
    rejected = await createRepoCellApi(invalid).run(
      { ...action, executor: { kind: "agent", id: "runtime-session:unrelated-runtime" } },
      binding,
    );
  assert.equal(rejected.code, "executor_binding_invalid");
  assert.equal(invalid.tailAssignments, 1);
  assert.equal(invalid.observedActor, null);
});

test("runtime.run verifies its executor claim and spawns in one publication turn", async () => {
  const payload = {
      runtimeInstanceId: "runtime-instance",
      cwd: { scope: "repo-root" },
      prompt: "Continue the held execution",
      taskId,
      dispatchKey: "claimed-runtime-run",
    },
    context = contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => lease,
    ),
    spawned = createRepoCellApi(context).spawnRuntime({ ...payload, executor: runtimeActor.executor }, binding);
  // The worktree is prepared before the dispatch enters the publication queue.
  assert.equal(context.tailAssignments, 0);
  await spawned;
  assert.equal(context.tailAssignments, 1);
  assert.deepEqual(context.prepared, [payload]);
  assert.deepEqual(context.spawned, [{ payload, actor: runtimeActor }]);
  assert.equal(context.taskReads, 0, "the spawner owns the single task projection check");

  const invalid = contextFor(
    Promise.resolve(),
    () => null,
    () => lease,
  );
  await assert.rejects(
    createRepoCellApi(invalid).spawnRuntime(
      { ...payload, executor: { kind: "agent", id: "runtime-session:unrelated-runtime" } },
      binding,
    ),
    (error: unknown) => (error as { readonly code?: unknown }).code === "executor_binding_invalid",
  );
  assert.equal(invalid.tailAssignments, 1);
  assert.deepEqual(invalid.spawned, []);
});

test("spawnRuntime prepares causal Git history outside enqueueRuntimePublication and forwards the snapshot", async () => {
  const payload = {
      runtimeInstanceId: "runtime-instance",
      cwd: { scope: "repo-root" },
      prompt: "Continue the held execution",
      taskId,
      dispatchKey: "causal-git-prequeue",
    },
    snapshot = {
      readPathHistory: () => ({ availability: "available" as const, stdout: "" }),
    },
    context = contextFor(
      Promise.resolve(),
      () => runtimeSession,
      () => lease,
    );
  let preparedCount = 0;
  let receivedSnapshot: unknown = null;
  let releaseGit!: () => void;
  const gitGate = new Promise<void>((resolve) => {
    releaseGit = resolve;
  });
  Object.assign(context.runtimeSpawner, {
    prepareCausalGitHistory: async (spawnPayload: unknown) => {
      assert.deepEqual(spawnPayload, payload);
      assert.equal(context.tailAssignments, 0, "causal Git snapshot runs before entering the write queue");
      preparedCount += 1;
      await gitGate;
      return snapshot;
    },
    spawnTask: (
      spawnPayload: unknown,
      verified: RepoCellBinding,
      _worktree: unknown,
      _projection: unknown,
      _progress: unknown,
      causalGitHistory: unknown,
    ) => {
      receivedSnapshot = causalGitHistory;
      context.spawned.push({ payload: spawnPayload, actor: verified.actor });
      return Promise.resolve({ ok: true });
    },
  });
  const pendingSpawn = createRepoCellApi(context).spawnRuntime(
    { ...payload, executor: runtimeActor.executor },
    binding,
  );
  for (let tick = 0; tick < 10 && preparedCount === 0; tick += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(preparedCount, 1);
  assert.equal(context.tailAssignments, 0, "paused Git collection has not entered enqueueRuntimePublication");
  // An ordinary write enters and completes on the write queue while Git collection is still paused.
  const ordinaryWrite = await createRepoCellApi(context).run(action, binding);
  assert.equal(ordinaryWrite.outcome, "applied");
  assert.equal(context.tailAssignments, 1);
  releaseGit();
  await pendingSpawn;
  assert.equal(context.tailAssignments, 2);
  assert.equal(receivedSnapshot, snapshot, "the pre-collected snapshot rides into spawnTask");
});

test("executor-free actions reach the publication queue synchronously", async () => {
  const context = contextFor(
      Promise.resolve(),
      () => null,
      () => null,
    ),
    { executor: _executor, ...executorFreeAction } = action,
    receipt = createRepoCellApi(context).run(executorFreeAction, binding);

  assert.equal(context.tailAssignments, 1);
  assert.equal((await receipt).outcome, "applied");
  assert.equal(context.tailAssignments, 1);
});

test("empty executor markers do not add a writer-cut queue hop", async () => {
  for (const executor of [null, undefined]) {
    const context = contextFor(
        Promise.resolve(),
        () => null,
        () => null,
      ),
      receipt = await createRepoCellApi(context).run({ ...action, executor }, binding);

    assert.equal(receipt.outcome, "applied");
    assert.equal(context.tailAssignments, 1, `executor=${String(executor)}`);
  }
});

function contextFor(
  tail: Promise<void>,
  readRuntimeSession: () => RuntimeSession | null,
  currentLease: () => LeaseV1 | null,
  taskStatus?: () => string,
): RepoCellApiContext & {
  readonly observedActor: RepoCellBinding["actor"] | null;
  readonly tailAssignments: number;
  readonly taskReads: number;
  readonly spawned: readonly { readonly payload: unknown; readonly actor: RepoCellBinding["actor"] }[];
} {
  let currentTail = tail,
    tailAssignments = 0;
  const activeWriter = { workspaceId: "repository", generation: 1, ownerId: "daemon" },
    fixture = {
      // Pre-queue reads resolve gate requirements from settings; this fixture declares no gates or workflows.
      extracted: {
        requiredCellText: (value: unknown) => String(value),
        // executeAction below is an admission stub; it does not emit a submitted event to continue.
        store: { readTaskEvent: () => null },
        settings: {
          read: () => ({}),
          readRepository: () => ({ gates: [] }),
        },
      },
      mode: "local",
      fleetRoster: null,
      input: { repoId: "repository" },
      rejected: (opId: string, code: string, nextAction: string) => ({
        outcome: "op_rejected",
        opId,
        code,
        nextAction,
      }),
      operationId: () => "op-runtime-first-write",
      failed,
      fatalCellError: () => false,
      errorOperationId: () => null,
      cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      requiredCellText: (value: unknown) => String(value),
      dispatchRead: () => null,
      state: "attached",
      attemptRecovery: async () => undefined,
      causeClass: null,
      latched: () => "latched",
      latchWith: () => undefined,
      queueDepth: 0,
      // The shared append tracker: every queued write records itself here, so the fixture keeps one.
      writeQueue: { waiting: [], nowMs: () => 0 },
      get tail() {
        return currentTail;
      },
      set tail(value: Promise<void>) {
        currentTail = value;
        tailAssignments += 1;
      },
      get tailAssignments() {
        return tailAssignments;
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
      rootDir: "/repository",
      store: {
        readHead: () => ({ revision: 2 }),
        materializationHealth: () => ({
          state: "ok",
          pendingWalEvents: 0,
          lastCheckpointRevision: 2,
          lastCheckpointAt: null,
        }),
        readCommandOutcome: () => ({
          opId: "op-runtime-first-write",
          status: "accepted_durable",
          firstRevision: 3,
          lastRevision: 3,
          recordedAt: now,
          memberOpIds: ["op-runtime-first-write"],
        }),
        readEvent: () => ({ opId: "op-runtime-first-write" }),
        publication: () => ({
          commitSha: null,
          cut: { repoId: "repository", revision: 3, headDigest: "sha256:fixture" },
        }),
        ledgerMetadata: () => ({ repoId: "repository", generation: 1, revision: 3, storage: "sqlite" }),
        followerStatus: () => ({
          git: {
            status: "verified",
            cut: { repoId: "repository", revision: 3, headDigest: "sha256:fixture" },
            commitSha: "git-fixture",
          },
          worktree: {
            status: "verified",
            cut: { repoId: "repository", revision: 3, headDigest: "sha256:fixture" },
            commitSha: "worktree-fixture",
          },
        }),
      },
      projection: {
        read: (candidateTaskId: string) => {
          fixture.taskReads += 1;
          const status = taskStatus?.();
          return {
            packagePath: candidateTaskId === taskId ? `tasks/${packageBasenameFor(taskId)}` : null,
            snapshot: {
              task: {
                taskId: candidateTaskId,
                iteration: 1,
                completionGateIds: [],
                ...(status === undefined ? {} : { status }),
              },
              executions: [{ iteration: 1, executionId, submission: { commitSha: null } }],
            },
          };
        },
        readTaskCompletion: () => null,
        readRuntimeSession,
        currentLease,
        readCut: () => ({ status: "ready", watermark: 3, sourceRevision: 3 }),
        readDocument: () => ({ status: "ready", document: null, watermark: 3, sourceRevision: 3 }),
      },
      now: () => now,
      executeAction: (_action: unknown, verified: RepoCellBinding) => {
        fixture.observedActor = verified.actor;
        return Promise.resolve({
          outcome: "applied",
          opId: "op-runtime-first-write",
          revision: 3,
          evidence: "{}",
          visibility: "center",
          proof: {
            committedRevision: 3,
            appliedCut: 3,
            durable: true,
            canonicalVisible: true,
            worktreeVisible: null,
          },
        });
      },
      runtimeSpawner: {
        prepareProgress: () => {
          assert.equal(fixture.tailAssignments, 0, "progress is prepared before the writer publication turn");
          return Promise.resolve({ head: "abc1234 fixture", changedFiles: 0, unavailable: null });
        },
        prepareWorktree: (payload: unknown) => {
          fixture.prepared.push(payload);
          return Promise.resolve({ cwd: "/repository/.worktrees/runtime" });
        },
        spawn: (payload: unknown, verified: RepoCellBinding) => {
          fixture.spawned.push({ payload, actor: verified.actor });
          return Promise.resolve({ ok: true });
        },
        spawnTask: (payload: unknown, verified: RepoCellBinding) => {
          fixture.spawned.push({ payload, actor: verified.actor });
          return Promise.resolve({ ok: true });
        },
      },
      observedActor: null as RepoCellBinding["actor"] | null,
      taskReads: 0,
      prepared: [] as unknown[],
      spawned: [] as { readonly payload: unknown; readonly actor: RepoCellBinding["actor"] }[],
    };
  return fixture as unknown as RepoCellApiContext & {
    readonly observedActor: RepoCellBinding["actor"] | null;
    readonly tailAssignments: number;
    readonly taskReads: number;
    readonly prepared: readonly unknown[];
    readonly spawned: readonly { readonly payload: unknown; readonly actor: RepoCellBinding["actor"] }[];
  };
}

function packageBasenameFor(candidateTaskId: string): string {
  return `${candidateTaskId}-runtime-first-write`;
}
