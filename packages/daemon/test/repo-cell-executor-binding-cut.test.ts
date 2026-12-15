// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import type { RepoCell, RepoCellApiContext, RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import {
  bindWriterGenerationToken,
  type LeaseV1,
  type RuntimeSession,
  type TaskLifecycleSnapshot,
  type TaskProjection,
  type TaskProjectionQueries,
  type TaskRelationProjectionRead,
} from "@harness-anything/kernel";
import { createRepoCellApi } from "../src/daemon-host/repo-cell-api.ts";
import { failed } from "../src/daemon-host/repo-cell-settlement.ts";
import { policyTestCenter, provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import {
  type AsyncGitHistoryLogRunner,
  runGitHistoryLogAsync,
  runProcessText,
} from "../src/daemon-host/process-port.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import { enqueueRuntimePublication } from "../src/daemon-host/runtime-publication-queue.ts";
import type { RuntimeLauncher } from "../src/daemon-host/runtime-spawn-types.ts";
import { fixtureFence, settleSettingsEvent, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import type { DaemonTaskSnapshotListResult } from "@harness-anything/application/internal/queries/task-query-types.ts";
import { repoCellTaskQueryJudgmentsFor } from "../src/daemon-host/repo-cell.ts";
import { openRepoReadClient } from "../src/daemon-host/repo-read-pool.ts";
import { closeAllRepoReadRuntimes, executeRepoReadRequest } from "../src/daemon-host/repo-read-worker.ts";
import { makeTaskQueryReadModel } from "../src/daemon-host/task-query-read.ts";
import {
  REPO_WRITER_PROTOCOL_VERSION,
  type RepoWriterBootstrapV1,
  type RepoWriterRequestV1,
  serializeWriterError,
} from "../src/daemon-host/repo-writer-protocol.ts";
import { deliveryRepository } from "./fixtures/task-delivery-repository.ts";
import { connectRepoWriterHost, repoOrchestrationShardIndex } from "../src/daemon-host/repo-writer-host.ts";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { openWriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";

{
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
        `ha task artifact add ${taskId} --source <path> --destination artifacts/<name>`,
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
        `ha task artifact add ${taskId} --source <path> --destination artifacts/<name>`,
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
            git: { status: "pending", cut: null, commitSha: null },
            worktree: { status: "pending", cut: null, commitSha: null },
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
}

// --- Consolidated from repo-cell-dispatch-git-isolation.test.ts ---
{
  const actor = { principal: { personId: "person-git-isolation" }, executor: null } as const;
  const TARGET = "packages/demo/src/target.ts";
  const OTHER = "packages/demo/src/other.ts";
  const HIST_TASK = "task_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const DISPATCH_TASK = "task_bbbbbbbbbbbbbbbbbbbbbbbbbb";
  const DRIFT_TASK = "task_cccccccccccccccccccccccccc";

  function git(cwd: string, ...args: string[]): string {
    return runProcessText(
      "git",
      [
        "-c",
        "user.name=Git Isolation Test",
        "-c",
        "user.email=git-isolation@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      cwd,
    );
  }

  function writeRepoFile(root: string, file: string, body: string): void {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), body);
  }

  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function stopStubProcess(child: ReturnType<typeof spawn>): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    if (child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    } else {
      child.kill("SIGKILL");
    }
    await closed;
  }

  function stubRuntimeInstances() {
    return [
      {
        schemaVersion: 2 as const,
        instanceId: "stub",
        name: "Stub",
        kindId: "codex" as const,
        installationId: "installation-stub",
        providerId: "openai" as const,
        models: ["stub-model"],
        defaultModel: "stub-model",
        enabled: true,
        permissionMode: "workspace-write" as const,
        codex: {},
        authMode: "subscription" as const,
        authState: "configured" as const,
        authReadiness: { status: "ready" as const, code: null, hint: null },
        isolationState: "enforced" as const,
      },
    ];
  }

  async function setupIsolationFixture(options: {
    readonly name: string;
    readonly runGitHistoryAsync: AsyncGitHistoryLogRunner;
  }) {
    const parent = mkdtempSync(path.join(tmpdir(), `ha-dispatch-git-iso-${options.name}-`)),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = workspaceId(`dispatch-git-iso-${options.name}`),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      launchedPrompts: string[] = [],
      spawnedChildren: ReturnType<typeof spawn>[] = [];

    mkdirSync(rootDir);
    git(rootDir, "init", "-q", "-b", "main");
    writeRepoFile(rootDir, TARGET, "export const target = 1;\n");
    writeRepoFile(rootDir, OTHER, "export const other = 1;\n");
    writeRepoFile(rootDir, ".gitignore", "harness/\n.harness/\n.worktrees/\n");
    mkdirSync(path.join(rootDir, "harness"));
    writeFileSync(
      path.join(rootDir, "harness/harness.yaml"),
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings:\n  defaultVertical: software/coding\n  defaultPreset: standard-task\n  defaultProfile: baseline\n",
    );
    git(rootDir, "add", "-A");
    git(rootDir, "commit", "-qm", "chore: seed repository");
    git(rootDir, "checkout", "-q", "-b", HIST_TASK);
    writeRepoFile(rootDir, TARGET, "export const target = 2;\n");
    git(rootDir, "commit", "-qam", "feat: update target");
    git(rootDir, "checkout", "-q", "main");
    git(rootDir, "merge", "-q", "--no-ff", "-m", `Merge pull request #77 from owner/${HIST_TASK}`, HIST_TASK);

    provisionPolicyTestRepository(repoId);
    const runtimeInstances = stubRuntimeInstances,
      fence = fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs"));
    await settleSettingsEvent({ repoId, rootDir, writerEpochFence: fence, runtimeInstances: runtimeInstances() });

    const runtimeLaunch: RuntimeLauncher = (_prepared, persistence) => {
      const child = spawn("git", ["hash-object", "--stdin"], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
      if (!child.pid) throw new Error("stub runtime child did not expose a pid");
      child.unref();
      spawnedChildren.push(child);
      return {
        pid: child.pid,
        onOutput: (listener) => {
          queueMicrotask(() =>
            listener(
              JSON.stringify({ type: "thread.started", thread_id: `provider-${persistence.dispatchId}` }) + "\n",
            ),
          );
        },
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => {
          void stopStubProcess(child);
        },
        terminateTree: () => stopStubProcess(child),
      };
    };

    const cell = await openRepoWriterCell(
      {
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: `dispatch-git-iso-${options.name}`,
        identitySession: async () => binding.identityAuthorization.session,
        authorizationCenter: policyTestCenter,
        defaultWriterEpochFence: fence,
        runtimeDaemonRoute: {
          userRoot,
          daemonId: "test",
          endpoint: path.join(parent, "socket"),
        },
        runtimeInstances,
        prepareRuntimeLaunch: async (instanceId, request) => {
          launchedPrompts.push(request.prompt);
          return {
            definition: {
              schema: "agent-definition-snapshot/v1",
              configVersion: 1,
              instanceId,
              installationId: "installation-stub",
              kindId: "codex",
              providerId: "openai",
              model: "stub-model",
              reasoningEffort: null,
              endpointKind: "official",
              baseUrlHash: null,
              authMode: "subscription",
            },
            installation: {
              installationId: "installation-stub",
              kindId: "codex",
              executablePath: "/fixture/stub",
              version: "1.0.0",
              observedAt: "2026-11-23T00:00:00.000Z",
            },
            executablePath: "/fixture/stub",
            args: request.providerSessionId ? [request.providerSessionId] : [],
            env: process.env,
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
        runtimeLaunch,
        runGitHistoryAsync: options.runGitHistoryAsync,
      },
      { close: async () => undefined } as never,
    );

    // Seed an in-effect governing Decision with a rejected redline and an anchored Fact for TARGET.
    const proposed = await cell.run(
      {
        kind: "decision-propose",
        jsonInput: JSON.stringify({
          title: "Keep dispatch Git outside single-writer slot",
          question: "Where should reverse-trace Git history run during dispatch?",
          riskTier: "low",
          urgency: "low",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["packages/demo/src"], productLines: [] },
          chosen: [{ id: "CH1", text: "Pre-collect Git history asynchronously outside enqueueRuntimePublication" }],
          rejected: [
            {
              id: "RJ1",
              text: "Run synchronous git log inside enqueueRuntimePublication",
              whyNot: "Blocks concurrent ordinary writes on the RepoCell single-writer slot.",
            },
          ],
          claims: [],
          fulfillments: [],
        }),
        body: "# Decision\n\n## 背景\n\nKeep write slots isolated.\n\n## 权衡\n\nAsync pre-collection.\n\n## 结论\n\nPre-collect outside write slot.\n",
      },
      binding,
    );
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = String((JSON.parse(String(proposed.evidence)) as { readonly decisionId: string }).decisionId),
      arbiter = withPolicyGroup(
        {
          actor: { principal: { personId: `person-arbiter-${options.name}` }, executor: null },
          source: "local" as const,
        },
        "maintainer",
      ),
      accepted = await cell.run(
        {
          kind: "decision-accept",
          decisionId,
          rationale: "Enforce CH1 write-slot isolation.",
          judgmentOnlyRationale: "Test fixture acceptance.",
        },
        arbiter,
      );
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    await waitForFixturePublication(cell as unknown as RepoCell, accepted.opId, arbiter);

    const factReceipt = await cell.run(
      {
        kind: "fact-record",
        statement: "TARGET history is collected outside the single-writer slot.",
        evidenceSource: `${TARGET}:1-2`,
        confidence: "high",
        memoryClass: "episodic",
        memoryTags: [],
      },
      binding,
    );
    assert.equal(factReceipt.outcome, "applied", JSON.stringify(factReceipt));
    await waitForFixturePublication(cell as unknown as RepoCell, factReceipt.opId, binding);

    return {
      parent,
      rootDir,
      repoId,
      binding,
      cell,
      decisionId,
      launchedPrompts,
      cleanup: async () => {
        await Promise.all(spawnedChildren.map((child) => stopStubProcess(child)));
        await cell.close();
        removeTempRepository(parent);
      },
    };
  }

  test(
    "paused dispatch Git history collection does not block concurrent accepted_durable writes on the same RepoCell (dec_9979850C CH1/F7)",
    { timeout: 60_000 },
    async () => {
      const gitEntered = deferred<void>();
      const releaseGit = deferred<void>();
      let pauseArmed = false;
      let enteredWriteSlot = false;
      let gitCallsBeforeWriteSlot = 0;
      let gitCallsInsideWriteSlot = 0;
      let gitReleased = false;

      const fixture = await setupIsolationFixture({
        name: "paused-git",
        runGitHistoryAsync: async (rootDir, args, timeoutMs) => {
          if (enteredWriteSlot) gitCallsInsideWriteSlot += 1;
          else gitCallsBeforeWriteSlot += 1;
          if (pauseArmed) {
            gitEntered.resolve();
            await releaseGit.promise;
          }
          return runGitHistoryLogAsync(rootDir, args, timeoutMs);
        },
      });
      try {
        const { rootDir, binding, cell, decisionId, launchedPrompts } = fixture;
        const created = await cell.run(
          { kind: "task-create", taskId: DISPATCH_TASK, title: "Dispatch with paused Git", presetId: "docs-task" },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell as unknown as RepoCell, created.opId, binding);
        const packagePath = String((created as Record<string, unknown>).packagePath);
        await realizeTaskPlanFixture(
          rootDir,
          packagePath,
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Dispatch with paused Git",
          `Target code path: \`${TARGET}\`.`,
        );
        const started = await cell.run({ kind: "task-start", taskId: DISPATCH_TASK }, binding);
        assert.equal(started.outcome, "applied", JSON.stringify(started));

        pauseArmed = true;
        let spawnSettled = false;
        const spawnPromise = cell
          .spawnRuntime(
            {
              taskId: DISPATCH_TASK,
              runtimeInstanceId: "stub",
              cwd: { scope: "repo-root" },
              dispatchKey: "dispatch-paused-git-ch1",
            },
            binding,
            undefined,
            () => {
              enteredWriteSlot = true;
            },
          )
          .then((receipt) => {
            spawnSettled = true;
            return receipt;
          });

        // Wait until the real async Git history runner is actively paused in-flight.
        await gitEntered.promise;
        assert.equal(enteredWriteSlot, false, "paused Git collection must not hold the single-writer slot");
        assert.equal(cell.status().queueDepth, 0, "the RepoCell write queue remains idle while Git is paused");

        // Execute concurrent ordinary writes on the SAME RepoCell while dispatch Git is paused.
        const concurrentFact = await cell.run(
          {
            kind: "fact-record",
            statement: "Ordinary write accepted durably while dispatch Git history is paused.",
            evidenceSource: `${OTHER}:1`,
            confidence: "high",
            memoryClass: "episodic",
            memoryTags: [],
          },
          binding,
        );
        assert.equal(concurrentFact.outcome, "applied", JSON.stringify(concurrentFact));
        assert.equal(concurrentFact.status, "accepted_durable", JSON.stringify(concurrentFact));
        assert.equal(concurrentFact.proof?.durable, true);

        const concurrentTask = await cell.run(
          { kind: "task-create", taskId: "task_concurrent_ordinary_write", title: "Concurrent task create" },
          binding,
        );
        assert.equal(concurrentTask.outcome, "applied", JSON.stringify(concurrentTask));
        assert.equal(concurrentTask.status, "accepted_durable", JSON.stringify(concurrentTask));

        // Confirm dispatch is still paused on Git and has not yet entered the write slot.
        assert.equal(gitReleased, false);
        assert.equal(spawnSettled, false);
        assert.equal(enteredWriteSlot, false);

        // Release Git and confirm dispatch completes normally with real reverse-traced causal context.
        gitReleased = true;
        releaseGit.resolve();
        const spawnReceipt = await spawnPromise;
        assert.equal(typeof spawnReceipt.dispatchId, "string", JSON.stringify(spawnReceipt));
        assert.equal(typeof spawnReceipt.runtimeSessionId, "string", JSON.stringify(spawnReceipt));
        assert.equal(enteredWriteSlot, true, "dispatch entered the write slot after Git snapshot finished");
        assert.ok(gitCallsBeforeWriteSlot >= 2, "real git log/branch history ran before entering the write slot");
        assert.equal(gitCallsInsideWriteSlot, 0, "zero Git subprocesses ran inside enqueueRuntimePublication");

        assert.equal(launchedPrompts.length, 1);
        const prompt = launchedPrompts[0]!;
        assert.match(
          prompt,
          new RegExp(`<redline ref="decision/${decisionId}/RJ1" trace-path="${TARGET.replaceAll(".", "\\.")}">`, "u"),
          "launched mission contains the reverse-traced redline",
        );
        assert.match(
          prompt,
          new RegExp(`<anchored ref="fact/F-[0-9A-F]+" trace-path="${TARGET.replaceAll(".", "\\.")}">`, "u"),
          "launched mission contains the reverse-traced anchored fact",
        );
      } finally {
        releaseGit.resolve();
        await fixture.cleanup();
      }
    },
  );

  test("negative control validity: pausing work inside enqueueRuntimePublication blocks a concurrent RepoCell write until released", async () => {
    const repoId = "negative-control-write-slot-blocks";
    provisionPolicyTestRepository(repoId);
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      slotEntered = deferred<void>(),
      releaseSlot = deferred<void>();
    const context = {
      mode: "local",
      state: "attached",
      causeClass: null,
      recoveryUncertain: false,
      queueDepth: 0,
      tail: Promise.resolve(),
      writeQueue: { waiting: [], nowMs: () => 0 },
      activeWriter: { workspaceId: repoId, generation: 1, ownerId: "test" },
      writerToken: null,
      activeWriterEpochFence: null,
      activeWriterEpochFenceDescriptor: null,
      input: { repoId },
      store: { readHead: () => ({ revision: 1 }) },
      projection: { readCut: () => ({ status: "ready", watermark: 1, sourceRevision: 1 }) },
      replica: { kick: () => undefined },
      now: () => "2026-11-23T00:00:00.000Z",
      operationId: () => "op-control",
      cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      attemptRecovery: async () => undefined,
      latched: () => "latched",
    } as unknown as RepoCellApiContext;
    // Bind a valid writer token for assertCurrentWriter.
    const { bindWriterGenerationToken } = await import("@harness-anything/kernel");
    Object.assign(context, { writerToken: bindWriterGenerationToken(context.activeWriter) });

    // Simulate what happens if Git collection is placed INSIDE enqueueRuntimePublication:
    const blockedDispatch = enqueueRuntimePublication(
      context,
      "runtime-run",
      { kind: "runtime-spawn", taskId: null },
      binding,
      async () => {
        slotEntered.resolve();
        await releaseSlot.promise;
        return { runtimeSessionId: "runtime_blocked_inside_slot" };
      },
    );
    await slotEntered.promise;

    let concurrentWriteSettled = false;
    const concurrentWrite = enqueueRuntimePublication(
      context,
      "runtime-run",
      { kind: "runtime-spawn", taskId: null },
      binding,
      () => ({ status: "accepted_durable", opId: "op-ordinary" }),
    ).then((result) => {
      concurrentWriteSettled = true;
      return result;
    });

    // Across multiple event-loop turns, the concurrent write stays blocked behind the paused slot.
    for (let turn = 0; turn < 10; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(concurrentWriteSettled, false, "a pause inside enqueueRuntimePublication blocks concurrent writes");
    assert.equal(context.queueDepth, 1, "one concurrent write is waiting behind the paused head");
    assert.equal(context.writeQueue.waiting.length, 2, "head plus waiting concurrent write are both tracked");

    releaseSlot.resolve();
    await blockedDispatch;
    const writeResult = await concurrentWrite;
    assert.equal(concurrentWriteSettled, true);
    assert.equal(writeResult.status, "accepted_durable");
    assert.equal(context.queueDepth, 0);
  });

  test(
    "concurrent task_plan.md path drift during paused Git preparation never falls back to Git inside the write slot",
    { timeout: 60_000 },
    async () => {
      const gitEntered = deferred<void>();
      const releaseGit = deferred<void>();
      let pauseArmed = false;
      let enteredWriteSlot = false;
      let gitCallsInsideWriteSlot = 0;

      const fixture = await setupIsolationFixture({
        name: "path-drift",
        runGitHistoryAsync: async (rootDir, args, timeoutMs) => {
          if (enteredWriteSlot) gitCallsInsideWriteSlot += 1;
          if (pauseArmed) {
            gitEntered.resolve();
            await releaseGit.promise;
          }
          return runGitHistoryLogAsync(rootDir, args, timeoutMs);
        },
      });
      try {
        const { rootDir, binding, cell, decisionId, launchedPrompts } = fixture;
        const created = await cell.run(
          { kind: "task-create", taskId: DRIFT_TASK, title: "Dispatch with plan path drift", presetId: "docs-task" },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell as unknown as RepoCell, created.opId, binding);
        const packagePath = String((created as Record<string, unknown>).packagePath);
        await realizeTaskPlanFixture(
          rootDir,
          packagePath,
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Dispatch with plan path drift",
          `Initial target: \`${TARGET}\`.`,
        );
        const started = await cell.run({ kind: "task-start", taskId: DRIFT_TASK }, binding);
        assert.equal(started.outcome, "applied", JSON.stringify(started));

        pauseArmed = true;
        const spawnPromise = cell.spawnRuntime(
          {
            taskId: DRIFT_TASK,
            runtimeInstanceId: "stub",
            cwd: { scope: "repo-root" },
            dispatchKey: "dispatch-path-drift-ch1",
          },
          binding,
          undefined,
          () => {
            enteredWriteSlot = true;
          },
        );

        await gitEntered.promise;
        assert.equal(enteredWriteSlot, false);

        // Concurrently mutate task_plan.md so its traced code path drifts from TARGET to OTHER.
        await realizeTaskPlanFixture(
          rootDir,
          packagePath,
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Dispatch with plan path drift",
          `Updated target: \`${OTHER}\`.`,
        );
        await cell.settlePendingMaterialization("plan path drift");

        releaseGit.resolve();
        const spawnReceipt = await spawnPromise;
        assert.equal(typeof spawnReceipt.dispatchId, "string", JSON.stringify(spawnReceipt));
        assert.equal(enteredWriteSlot, true);
        assert.equal(
          gitCallsInsideWriteSlot,
          0,
          "path drift must never fall back to running Git inside the write slot",
        );

        // Module-scoped redline still resolves cleanly against the updated plan path OTHER,
        // while TARGET's anchored fact is not attributed to OTHER.
        assert.equal(launchedPrompts.length, 1);
        const prompt = launchedPrompts[0]!;
        assert.match(
          prompt,
          new RegExp(`<redline ref="decision/${decisionId}/RJ1" trace-path="${OTHER.replaceAll(".", "\\.")}">`, "u"),
        );
        assert.doesNotMatch(
          prompt,
          new RegExp(`trace-path="${TARGET.replaceAll(".", "\\.")}"`, "u"),
          "stale TARGET snapshot is never attributed after path drift",
        );
      } finally {
        releaseGit.resolve();
        await fixture.cleanup();
      }
    },
  );
}

// --- Consolidated from repo-read-pool-deferred-delivery.test.ts ---
{
  class InProcessReadWorker extends EventEmitter {
    readDispatches = 0;
    private readonly createRuntime: Parameters<typeof executeRepoReadRequest>[1];
    constructor(createRuntime: Parameters<typeof executeRepoReadRequest>[1]) {
      super();
      this.createRuntime = createRuntime;
    }
    ref() {}
    unref() {}
    postMessage(request: RepoWriterRequestV1) {
      const payload = request.payload as { readonly method?: string };
      if (payload.method !== "close" && payload.method !== "closeReader") this.readDispatches += 1;
      void executeRepoReadRequest(request, this.createRuntime)
        .then((value) => {
          this.emit("message", {
            schema: "harness-repo-writer-receipt/v1",
            protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
            requestId: request.requestId,
            outcome: "ok",
            value,
          });
        })
        .catch((error) => {
          this.emit("message", {
            schema: "harness-repo-writer-receipt/v1",
            protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
            requestId: request.requestId,
            outcome: "error",
            error: serializeWriterError(error),
          });
        });
    }
    terminate() {
      this.emit("exit", 0);
      return Promise.resolve(0);
    }
  }

  function makeListProjectionForSnapshots(
    baseProjection: TaskProjectionQueries,
    snapshots: readonly TaskLifecycleSnapshot[],
  ): TaskProjection {
    const uniqueSnapshots = snapshots.map((snapshot, index) => {
      const taskId = `task-s3-delivery-${String(index).padStart(2, "0")}`;
      return {
        ...snapshot,
        decisionRelations: [],
        task: snapshot.task ? { ...snapshot.task, taskId, title: `Delivery Task ${index}` } : null,
        executions: snapshot.executions.map((execution, execIndex) => ({
          ...execution,
          taskId,
          executionId: `exec-${index}-${execIndex}`,
        })),
      };
    });
    const byTaskId = new Map(uniqueSnapshots.map((snapshot) => [snapshot.task!.taskId, snapshot] as const));
    const emptyRelations = (status: "ready" = "ready"): TaskRelationProjectionRead => ({
      status,
      watermark: 1,
      sourceRevision: 1,
      rows: [],
      page: null,
    });
    return {
      getEntity: baseProjection.getEntity,
      readPresetSnapshot: baseProjection.readPresetSnapshot,
      read: (taskId: string) => ({
        status: "ready" as const,
        watermark: 1,
        sourceRevision: 1,
        packagePath: `tasks/${taskId}`,
        snapshot: byTaskId.get(taskId)!,
      }),
      readTaskIndex: () => ({
        status: "ready" as const,
        watermark: 1,
        sourceRevision: 1,
        rows: uniqueSnapshots.map((snapshot) => ({
          taskId: snapshot.task!.taskId,
          supersededBy: null,
          title: snapshot.task!.title,
          status: snapshot.task!.status,
          pinned: snapshot.task!.pinned,
          parentTaskId: snapshot.task!.metadata?.parentTaskId ?? null,
          workKind: snapshot.task!.metadata?.workKind ?? null,
          riskTier: snapshot.task!.metadata?.riskTier ?? null,
          urgency: snapshot.task!.metadata?.urgency ?? null,
          taskClass: snapshot.task!.taskClass,
          packageDisposition: snapshot.task!.packageDisposition ?? "active",
          packagePath: `tasks/${snapshot.task!.taskId}`,
          updatedAt: "2026-12-03T00:00:00.000Z",
        })),
        page: null,
        warnings: [],
      }),
      list: () => ({
        status: "ready" as const,
        watermark: 1,
        sourceRevision: 1,
        rows: uniqueSnapshots.map((snapshot) => ({
          taskId: snapshot.task!.taskId,
          packagePath: `tasks/${snapshot.task!.taskId}`,
          generation: "v1" as const,
          workspaceRevision: 1,
          createdAt: "2026-12-01T00:00:00.000Z",
          completedAt: null,
          updatedAt: "2026-12-03T00:00:00.000Z",
          snapshot,
        })),
        page: null,
        warnings: [],
      }),
      readTaskDependencyClosure: () => emptyRelations(),
      readTaskRelationsByTargets: () => emptyRelations(),
      readTaskRelationsBySources: () => emptyRelations(),
      readTaskStatuses: (taskIds?: readonly string[]) => ({
        status: "ready" as const,
        watermark: 1,
        sourceRevision: 1,
        rows: (taskIds ?? [...byTaskId.keys()]).map((taskId) => ({
          taskId,
          status: byTaskId.get(taskId)?.task?.status ?? null,
        })),
      }),
      readDecisions: () => ({
        status: "ready" as const,
        watermark: 1,
        sourceRevision: 1,
        decisions: [],
      }),
      listPinnedEntities: () => [],
    } as unknown as TaskProjection;
  }

  test("repo.tasks.list executes SQLite read worker exactly once across all Git delivery shapes and matches synchronous closeoutReadiness", async (t) => {
    const { root, projection: baseProjection, snapshots } = deliveryRepository(t, 4);
    const projection = makeListProjectionForSnapshots(baseProjection, snapshots);

    // Reference synchronous ground truth (outside DB read worker)
    const expected = makeTaskQueryReadModel({
      rootDir: root,
      projection,
      readPinnedEntities: projection.listPinnedEntities,
      judgments: repoCellTaskQueryJudgmentsFor(projection),
    }).guiTasks({});

    let worker!: InProcessReadWorker;
    const factory = () => {
      worker = new InProcessReadWorker(
        () =>
          ({
            read: () =>
              makeTaskQueryReadModel({
                rootDir: root,
                projection,
                readPinnedEntities: projection.listPinnedEntities,
                judgments: repoCellTaskQueryJudgmentsFor(projection),
              }).guiTasks({}),
            close: async () => {},
          }) as never,
      );
      queueMicrotask(() =>
        worker.emit("message", {
          schema: "harness-repo-writer-status/v1",
          protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
          kind: "attach-progress",
          progress: { phase: "ready", applied: null, total: null, watermark: null },
        }),
      );
      return worker as unknown as Worker;
    };

    const client = openRepoReadClient(
      {
        repoId: "s3-single-pass-delivery" as never,
        rootDir: root as never,
        ownerId: "test",
      },
      factory,
    );
    try {
      const actual = await client.request<DaemonTaskSnapshotListResult>("read", ["repo.tasks.list", {}]);
      assert.equal(
        worker.readDispatches,
        1,
        "repo.tasks.list with 11 submitted/delivered tasks must execute the DB read worker at most 1 time (zero MissingGitFactsError reruns)",
      );
      assert.deepEqual(expected.invalidRows, []);
      assert.deepEqual(actual.invalidRows, []);
      assert.equal(actual.rows.length, expected.rows.length);
      assert.equal(actual.rows.length, 11);
      assert.deepEqual(
        actual.rows.map((row) => ({
          taskId: row.taskId,
          closeoutAssessment: row.closeoutAssessment,
          deliveryStage: row.deliveryStage,
          board: row.board,
          visibility: row.visibility,
          capabilities: row.capabilities,
          phase: row.phase,
          risk: row.risk,
        })),
        expected.rows.map((row) => ({
          taskId: row.taskId,
          closeoutAssessment: row.closeoutAssessment,
          deliveryStage: row.deliveryStage,
          board: row.board,
          visibility: row.visibility,
          capabilities: row.capabilities,
          phase: row.phase,
          risk: row.risk,
        })),
      );
    } finally {
      await client.close();
      worker?.emit("exit", 0);
      await closeAllRepoReadRuntimes();
    }
  });
}

// --- Consolidated from repo-writer-host-exit.test.ts ---
{
  function makeBaseInput(postgres: boolean, suffix = "") {
    return {
      repoId: workspaceId(`writer-host-exit-${postgres ? "pg" : "sqlite"}${suffix}`),
      rootDir: canonicalRoot(process.cwd()),
      ownerId: "test",
      ...(postgres
        ? {
            storage: {
              backend: "postgres" as const,
              connectionString: "postgres://test",
              authorityConnectionString: "postgres://test",
            },
          }
        : {}),
    };
  }

  function makeBootstrap(input: ReturnType<typeof makeBaseInput>): RepoWriterBootstrapV1 {
    return {
      schema: "harness-repo-writer-bootstrap/v1",
      protocolVersion: 1,
      readyWatchdogState: new SharedArrayBuffer(8),
      config: {
        ...input,
        writerGeneration: 1,
      },
      capabilities: {
        runtimeInstanceScheduling: false,
        channelOutbound: false,
        canonicalStore: false,
        now: false,
        killpoint: false,
        shouldStop: false,
        runtimeInstances: false,
        fleetRuntimeInstances: false,
        authorizationCenter: false,
        identitySession: false,
        prepareRuntimeLaunch: false,
        reclaimRuntimeTempDirectory: false,
        listRuntimeTempSessionIds: false,
        reclaimSettledRuntimeTempDirectories: false,
        prepareDaemonGitEnvironment: false,
        runtimeLaunch: false,
        runtimeSignal: false,
      },
    };
  }

  class OrchestrationHostMock extends EventEmitter {
    terminated = 0;
    readonly posted: unknown[] = [];
    postMessage(message: unknown) {
      this.posted.push(message);
    }
    terminate() {
      this.terminated += 1;
      for (const item of this.posted) {
        const port = (item as { port?: { close?: () => void } } | null)?.port;
        port?.close?.();
      }
      this.emit("exit", 0);
      return Promise.resolve(0);
    }
  }

  class OrchestrationBackedWriter extends EventEmitter {
    readonly writes: RepoWriterRequestV1[] = [];
    terminated = 0;
    posted = Promise.withResolvers<void>();
    private readonly autoRespond: boolean;

    constructor(autoRespond: boolean) {
      super();
      this.autoRespond = autoRespond;
      this.on("orchestration-post", (message: RepoWriterRequestV1 | { schema: string; requestId: string }) => {
        this.#handlePosted(message);
      });
    }

    postMessage(message: RepoWriterRequestV1 | { schema: string; requestId: string }) {
      this.#handlePosted(message);
    }

    #handlePosted(message: RepoWriterRequestV1 | { schema: string; requestId: string }) {
      if (message.schema === "harness-repo-writer-control/v1") {
        this.emit("message", {
          schema: "harness-repo-writer-receipt/v1",
          requestId: message.requestId,
          outcome: "ok",
          value: null,
        });
        return;
      }
      if (message.schema === "harness-repo-writer-request/v1") {
        this.writes.push(message as RepoWriterRequestV1);
        this.posted.resolve();
        if (this.autoRespond) {
          this.emit("message", {
            schema: "harness-repo-writer-receipt/v1",
            requestId: message.requestId,
            outcome: "ok",
            value: { outcome: "applied", opId: "op-recovered" },
          });
        }
      }
    }

    terminate() {
      this.terminated += 1;
      if (this.terminated === 1) this.emit("exit", 1);
      return Promise.resolve(1);
    }

    unref() {}
  }

  test("connectRepoWriterHost emits error and terminates writer on unexpected orchestration host exit (dedicated & shared)", () => {
    for (const postgres of [false, true]) {
      const input = makeBaseInput(postgres, "-unexpected");
      const writer = new OrchestrationBackedWriter(false);
      const hostMock = new OrchestrationHostMock();
      const errors: Error[] = [];
      writer.on("error", (error: Error) => errors.push(error));

      connectRepoWriterHost(writer as unknown as Worker, makeBootstrap(input), {
        createHost: () => hostMock as unknown as Worker,
      });

      // Simulate orchestration worker crashing with OOM / exit(137) without emitting "error".
      hostMock.emit("exit", 137);
      assert.equal(errors.length, 1);
      assert.equal((errors[0] as Error & { code?: string }).code, "repo_orchestration_exited");
      assert.equal(writer.terminated, 1, "writer must be terminated when orchestration host exits");

      // On shared SQLite mode, the dead module-level host must have been cleared so the next connect spawns a fresh host.
      if (!postgres) {
        const nextWriter = new OrchestrationBackedWriter(false);
        const nextHostMock = new OrchestrationHostMock();
        let spawnedCount = 0;
        connectRepoWriterHost(nextWriter as unknown as Worker, makeBootstrap(makeBaseInput(false, "-reconnected")), {
          createHost: () => {
            spawnedCount += 1;
            return nextHostMock as unknown as Worker;
          },
        });
        assert.equal(spawnedCount, 1, "shared orchestration host reference must be cleared after exit");
        nextWriter.emit("exit", 0);
      }
    }
  });

  test("connectRepoWriterHost suppresses host exit handling during normal writer shutdown", () => {
    const input = makeBaseInput(true, "-normal-close");
    const writer = new OrchestrationBackedWriter(false);
    const hostMock = new OrchestrationHostMock();
    const errors: Error[] = [];
    writer.on("error", (error: Error) => errors.push(error));

    connectRepoWriterHost(writer as unknown as Worker, makeBootstrap(input), {
      createHost: () => hostMock as unknown as Worker,
    });

    // Normal writer exit terminates currentHost; hostMock's resulting "exit" must NOT emit an error on writer.
    writer.emit("exit", 0);
    assert.equal(hostMock.terminated, 1);
    assert.equal(errors.length, 0);
  });

  test("openWriterSupervisor fails in-flight request, resets queue, and recovers when orchestration host exits mid-write", async () => {
    const input = makeBaseInput(true, "-supervisor");
    const writers: OrchestrationBackedWriter[] = [];
    const hosts: OrchestrationHostMock[] = [];

    const supervisor = await openWriterSupervisor(input, {
      connectHost: (candidate, bootstrap) =>
        connectRepoWriterHost(candidate, bootstrap, {
          createHost: () => {
            const mock = new OrchestrationHostMock();
            hosts.push(mock);
            return mock as unknown as Worker;
          },
        }),
      createWorker: (_url, workerOptions) => {
        const writer = new OrchestrationBackedWriter(writers.length > 0);
        writers.push(writer);
        // connectHost is only called by openWriterSupervisor when candidate instanceof Worker; wire it directly here
        // so the test exercises the exact connectRepoWriterHost <-> openWriterSupervisor recovery loop.
        connectRepoWriterHost(writer as unknown as Worker, workerOptions.workerData, {
          createHost: () => {
            const mock = new OrchestrationHostMock();
            hosts.push(mock);
            return mock as unknown as Worker;
          },
        });
        queueMicrotask(() => {
          writer.emit("message", {
            schema: "harness-repo-writer-status/v1",
            kind: "ready",
            stagedWriteSlot: false,
            status: { ...input, state: "attached", generation: writers.length, queueDepth: 0 },
          });
        });
        return writer as unknown as Worker;
      },
    });

    try {
      const first = supervisor.request("run", { opId: "op-inflight-during-host-exit" });
      await writers[0]!.posted.promise;

      hosts[0]!.emit("exit", 1);
      await assert.rejects(first, { code: "repo_orchestration_exited" });
      assert.ok(writers[0]!.terminated >= 1);

      const recovered = await supervisor.request<{ outcome: string; opId: string }>("run", {
        opId: "op-after-recovery",
      });
      assert.equal(recovered.outcome, "applied");
      assert.equal(writers.length, 2);
      assert.equal(hosts.length, 2);
    } finally {
      await supervisor.close();
    }
  });

  test("connectRepoWriterHost shards SQLite repositories across the bounded 4-thread pool and closes all shards cleanly", () => {
    const shardCount = daemonRuntimePolicy.defaultValue.daemon.sqliteOrchestrationShardCount;
    assert.equal(shardCount, 4);

    // Pick distinct repoIds covering every shard index in [0, shardCount).
    const repoIdsByShard = new Map<number, string[]>();
    for (let i = 0; i < 200; i += 1) {
      const id = `shard-pool-repo-${i}`;
      const shard = repoOrchestrationShardIndex(id);
      assert.ok(shard >= 0 && shard < shardCount, `shard ${shard} out of bounds`);
      assert.equal(repoOrchestrationShardIndex(id), shard, "repoId shard mapping must be deterministic");
      const bucket = repoIdsByShard.get(shard) ?? [];
      if (bucket.length < 2) {
        bucket.push(id);
        repoIdsByShard.set(shard, bucket);
      }
      if (repoIdsByShard.size === shardCount && [...repoIdsByShard.values()].every((items) => items.length === 2))
        break;
    }
    assert.equal(repoIdsByShard.size, shardCount, "distinct SQLite repoIds must distribute across all 4 shards");

    const hosts: OrchestrationHostMock[] = [];
    const writersByShard = new Map<number, OrchestrationBackedWriter[]>();
    const hostByShard = new Map<number, OrchestrationHostMock>();

    for (const [shard, ids] of repoIdsByShard.entries()) {
      const shardWriters: OrchestrationBackedWriter[] = [];
      for (const id of ids) {
        const writer = new OrchestrationBackedWriter(false);
        let assignedHost: OrchestrationHostMock | undefined;
        connectRepoWriterHost(
          writer as unknown as Worker,
          makeBootstrap({ ...makeBaseInput(false), repoId: workspaceId(id) }),
          {
            createHost: () => {
              const mock = new OrchestrationHostMock();
              hosts.push(mock);
              assignedHost = mock;
              return mock as unknown as Worker;
            },
          },
        );
        if (assignedHost !== undefined) hostByShard.set(shard, assignedHost);
        shardWriters.push(writer);
      }
      writersByShard.set(shard, shardWriters);
    }

    // Same-shard repos share one host; 8 repos across 4 shards spawn exactly 4 hosts (1 per shard).
    assert.equal(hosts.length, shardCount, "pool must spawn at most one shared orchestration worker per shard");
    assert.equal(new Set(hostByShard.values()).size, shardCount, "each shard must have an independent host");

    // Reconnecting the same repoId reuses its existing shard host (0 new spawns).
    const sameRepoId = repoIdsByShard.get(0)![0]!;
    const sameRepoWriter = new OrchestrationBackedWriter(false);
    let extraSpawns = 0;
    connectRepoWriterHost(
      sameRepoWriter as unknown as Worker,
      makeBootstrap({ ...makeBaseInput(false), repoId: workspaceId(sameRepoId) }),
      {
        createHost: () => {
          extraSpawns += 1;
          return new OrchestrationHostMock() as unknown as Worker;
        },
      },
    );
    assert.equal(extraSpawns, 0, "same repoId must keep single-owner thread affinity to its shard");
    writersByShard.get(0)!.push(sameRepoWriter);

    // Closing one writer on a shard with multiple repos does not terminate that shard's host.
    const shard0Writers = writersByShard.get(0)!;
    shard0Writers.pop()!.emit("exit", 0);
    assert.equal(hostByShard.get(0)!.terminated, 0, "shard host must stay alive while other repos use it");

    // Unexpected exit of shard 1's host only clears shard 1 and does not affect shards 0, 2, 3.
    const shard1Errors: Error[] = [];
    for (const w of writersByShard.get(1)!) w.on("error", (error: Error) => shard1Errors.push(error));
    hostByShard.get(1)!.emit("exit", 137);
    assert.equal(shard1Errors.length, writersByShard.get(1)!.length);
    assert.equal(hostByShard.get(0)!.terminated, 0);
    assert.equal(hostByShard.get(2)!.terminated, 0);
    assert.equal(hostByShard.get(3)!.terminated, 0);

    // Reconnecting the exact same repoId on crashed shard 1 spawns a fresh host cleanly.
    const recoveredShard1Writer = new OrchestrationBackedWriter(false);
    const recoveredShard1Host = new OrchestrationHostMock();
    let shard1Respawns = 0;
    connectRepoWriterHost(
      recoveredShard1Writer as unknown as Worker,
      makeBootstrap({ ...makeBaseInput(false), repoId: workspaceId(repoIdsByShard.get(1)![0]!) }),
      {
        createHost: () => {
          shard1Respawns += 1;
          return recoveredShard1Host as unknown as Worker;
        },
      },
    );
    assert.equal(shard1Respawns, 1, "reconnecting same repoId after shard crash must spawn a fresh shard host");
    recoveredShard1Writer.emit("exit", 0);
    assert.equal(recoveredShard1Host.terminated, 1);

    // Shutting down all remaining writers closes every shard cleanly with 0 leaked workers.
    for (const [shard, shardWriters] of writersByShard.entries()) {
      if (shard === 1) continue;
      for (const w of shardWriters) w.emit("exit", 0);
      assert.equal(hostByShard.get(shard)!.terminated, 1, `shard ${shard} host must terminate on final writer exit`);
    }
  });
}
