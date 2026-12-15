// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  type AgentDefinitionSnapshot,
  type DispatchLifecycleQuery,
  type DispatchLifecycleRead,
  resolveHarnessLayout,
  runtimeDefinitionSnapshotArtifact,
  sha256Text,
} from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import {
  waitForArrival,
  waitForDurableValue,
  watchDirectoryArrival,
  watchFileArrival,
} from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import {
  appendIncidentActionReceipt,
  readIncidentActionReceipt,
} from "../src/daemon-host/decision-incident-receipt.ts";
import {
  appendRuntimeWorkerRecord,
  dispatchStreamPath,
  findLiveDispatchStreamPath,
  openDispatchStream,
  readDispatchStreamHeaders,
  readDispatchStreamSummary,
} from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { purgeRepoCache } from "../src/daemon-host/repo-cache-purge.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { authenticateRuntimeExecutionCredential } from "../src/daemon-host/runtime-execution-credential.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import { cancelRuntime } from "../src/daemon-host/runtime-spawn-control.ts";
import type { RuntimeBinding } from "../src/daemon-host/runtime-spawn-types.ts";
import { makeRuntimeSpawner } from "../src/daemon-host/runtime-spawn.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { materializeReport } from "./doc-sync-slice-a.fixtures.ts";
import { cloneGoldenGitRepo } from "./fixtures/runtime-git.ts";
import { definition as definitionImported1, initIngressRepo, installation } from "./fixtures/runtime-ingress.ts";
import { fixtureRuntimeProcess, recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { grantTestPolicyGroups, policyTestCenter, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { definition, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { actor } from "./task-surface.fixtures.ts";

const binding: RuntimeBinding = {
  actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "operator" } },
  source: { kind: "node", nodeId: "node-a" },
};
const runtimeSessionId = "runtime_111111111111111111111111";
const dispatchId = "dispatch_111111111111111111111111";
const now = "2026-11-08T08:00:00.000Z";

function fixture(t: test.TestContext) {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-missing-dispatch-ruling-"));
  t.after(() => removeTempRepository(rootDir));
  const session = {
    runtimeSessionId,
    instanceId: definition.instanceId,
    providerSessionId: null,
    liveness: "live" as const,
    outcome: null as "unknown" | null,
  };
  const owner = {
    ...binding,
    payload: { dispatchId },
    instanceId: definition.instanceId,
    processGroupPid: null as number | null,
  };
  const published: Array<{
    type: string;
    payload: Record<string, unknown>;
    opId: string;
    actor: RuntimeBinding["actor"];
    source: RuntimeBinding["source"];
    body?: string;
  }> = [];
  const terminationAttempts = { terminate: 0, terminateTree: 0 };
  let rulingResolved = false;
  const blockedLifecycleRead = async (): Promise<DispatchLifecycleRead> => ({
    status: "ready",
    watermark: 1,
    sourceRevision: 1,
    rows: [
      {
        attemptGroupId: "missing-dispatch-group",
        groupPhase: "settling",
        attempt: {
          dispatchId,
          runtimeSessionId,
          instanceId: definition.instanceId,
          fence: { owner: "node:node-a", verified: true, token: 1, epoch: null },
          reservation: {
            reservationId: `${definition.instanceId}/${dispatchId}`,
            instanceId: definition.instanceId,
            owner: "node:node-a",
          },
          task: null,
          workspaceRef: null,
          phase: "settling",
          process: "unknown",
          stopProof: "unproven",
          outcome: null,
          admittedRevision: 1,
          eventIds: ["missing-dispatch-event"],
        },
        successor: { admissible: false, dueAt: null },
        ruling: null,
        delivery: { status: "unregistered", targetRef: null, targetDigest: null, registeredRevision: null },
        revision: 1,
        policy: {
          attemptSettled: false,
          groupSettled: false,
          capacity: "held",
          capacityDisposition: "recovering",
          successorAdmissible: false,
          canResolveRuling: false,
          canRecover: false,
          blockerCode: "runtime_recovery_pending",
        },
      } as never,
    ],
    nextCursor: null,
  });
  const context = {
    input: {
      rootDir,
      repoId: "missing-dispatch-ruling",
      runtimeNode: { nodeId: "node-a" },
      now: () => now,
      remote: {
        readRuntimeSession: async () => session,
        readRuntimeSessions: async () => [session],
        readDispatchLifecycle: async (query: DispatchLifecycleQuery) =>
          !rulingResolved &&
          ((query.by === "active" && (!query.instanceId || query.instanceId === definition.instanceId)) ||
            (query.by === "session" && query.runtimeSessionId === runtimeSessionId))
            ? blockedLifecycleRead()
            : { status: "ready", watermark: 1, sourceRevision: 1, rows: [], nextCursor: null },
        readRuntimeDispatch: async () => owner,
      },
      reclaimRuntimeTempDirectory: () => assert.fail("a ruling is not a process stop proof or cleanup permission"),
      onAttemptTerminal: async () => assert.fail("a ruling cannot release a task lease without stop proof"),
    },
    processes: new Map(),
    exiting: new Set(),
    ownsModelSlot: () => false,
    publishRuntimeEvent: async (
      type: string,
      payload: Record<string, unknown>,
      opId: string,
      author: RuntimeBinding,
      body?: string,
    ) => {
      published.push({ type, payload, opId, actor: author.actor, source: author.source, body });
      if (type === "runtime_session_outcome_observed") session.outcome = payload.outcome as "unknown";
      if (payload.reasonCode === "ruling_resolved") rulingResolved = true;
    },
    controlReceipt: (opId: string, id: string, detail: string) => ({
      ok: true,
      outcome: "applied",
      opId,
      runtimeSessionId: id,
      detail,
    }),
  } as unknown as RuntimeSpawnerContext;
  return { rootDir, context, session, owner, published, terminationAttempts };
}

test("owner ruling closes a live session with no local owner, dispatch stream or recorded group, without stop proof", async (t) => {
  const f = fixture(t);
  await assert.rejects(cancelRuntime(f.context, { runtimeSessionId }, binding), {
    code: "runtime_process_group_unproven",
  });
  const reason = "Owner inspected the host and abandons the unrecoverable dispatch.";
  const receipt = await cancelRuntime(f.context, { runtimeSessionId, ruling: reason }, binding);
  assert.equal(receipt.detail, "ruling_resolved");
  assert.equal(f.session.outcome, "unknown");
  assert.equal(f.session.liveness, "live", "the ruling makes no physical exit observation");
  assert.deepEqual(
    f.published.map((event) => event.type),
    ["runtime_session_outcome_observed"],
  );
  const event = f.published[0]!;
  assert.equal(event.payload.reasonCode, "ruling_resolved");
  assert.equal(event.payload.dispatchId, dispatchId);
  assert.equal(event.payload.endedAt, now);
  assert.deepEqual(event.actor, binding.actor);
  assert.deepEqual(JSON.parse(event.body!), {
    schema: "runtime-ruling-resolution/v1",
    runtimeSessionId,
    dispatchId,
    from: "settling",
    to: "closed",
    event: "ruling_resolved",
    disposition: "abandoned_unproven",
    processStop: "unproven",
    actor: binding.actor,
    resolvedAt: now,
    reason,
  });
  await cancelRuntime(f.context, { runtimeSessionId, ruling: reason }, binding);
  assert.equal(f.published.length, 1, "repeated resolution cannot append a second terminal event");
});

for (const condition of [
  "stream",
  "recorded-group",
  "active-owner",
  "exiting-owner",
  "slot-owner",
  "foreign-person",
  "foreign-node",
  "blank-ruling",
] as const) {
  test(`owner ruling refuses ${condition} and makes no terminal write`, async (t) => {
    const f = fixture(t);
    if (condition === "stream")
      openDispatchStream(f.rootDir, {
        dispatchId,
        runtimeSessionId,
        taskId: null,
        executionId: null,
        instanceId: definition.instanceId,
        startedAt: now,
        binding,
      });
    if (condition === "recorded-group") f.owner.processGroupPid = process.pid;
    if (condition === "active-owner")
      f.context.processes.set(runtimeSessionId, {
        process: {
          terminate: () => {
            f.terminationAttempts.terminate += 1;
          },
          terminateTree: async () => {
            f.terminationAttempts.terminateTree += 1;
          },
        },
      } as never);
    if (condition === "exiting-owner") f.context.exiting.add(runtimeSessionId);
    const context = condition === "slot-owner" ? { ...f.context, ownsModelSlot: () => true } : f.context;
    const author =
      condition === "foreign-person"
        ? { ...binding, actor: { principal: { personId: "other" }, executor: null } }
        : condition === "foreign-node"
          ? { ...binding, source: { kind: "node" as const, nodeId: "node-b" } }
          : binding;
    const expected = condition.startsWith("foreign-")
      ? "execution_scope_mismatch"
      : condition === "blank-ruling"
        ? "invalid_runtime_ruling"
        : "runtime_ruling_not_allowed";
    await assert.rejects(
      cancelRuntime(
        context,
        { runtimeSessionId, ruling: condition === "blank-ruling" ? "  " : "Abandon dispatch" },
        author,
      ),
      { code: expected },
    );
    assert.deepEqual(f.published, []);
    if (condition === "active-owner") assert.deepEqual(f.terminationAttempts, { terminate: 0, terminateTree: 0 });
  });
}

for (const mission of ["implement", "review"] as const) {
  test(`failed recovery retains its instance but permits another ${mission} admission`, async (t) => {
    const f = fixture(t),
      ports = scheduleRuntimePorts();
    const healthyId = "healthy-instance";
    const admitted = Object.assign(new Error("healthy instance reached launch preparation"), {
      code: "fixture_admitted",
    });
    const diagnostics: unknown[] = [];
    const preparedInstances: string[] = [];
    const spawner = makeRuntimeSpawner({
      rootDir: f.rootDir,
      repoId: "missing-dispatch-ruling",
      daemonGeneration: 1,
      runtimeNode: { nodeId: "node-a" },
      runtimeDaemonRoute: {
        userRoot: path.join(f.rootDir, ".user"),
        daemonId: "test",
        endpoint: "/tmp/runtime-missing-dispatch-ruling.sock",
      },
      now: () => now,
      stream: { publish: () => ({}) as never },
      runtimeInstances: () => [...ports.runtimeInstances(), { ...ports.runtimeInstances()[0]!, instanceId: healthyId }],
      readSettings: () => ({ runtime: { allowedInstances: [definition.instanceId, healthyId] } }) as never,
      recordLifecycle: (event) => diagnostics.push(event),
      prepareLaunch: async (instanceId) => {
        preparedInstances.push(instanceId);
        throw admitted;
      },
      schedule: () => undefined,
      remote: {
        ...f.context.input.remote!,
        existing: async () => null,
        taskContext: async () => ({
          executionId: "execution-review",
          packageRoot: f.rootDir,
          worktree: null,
          mission: () => "Review the submitted cut.",
          planBody: null,
          riskTier: "low",
          riskTierFlowVersion: null,
          profileId: null,
          taskClass: "standard",
          causalContext: null,
          continuationContext: null,
          ownerReturnBody: null,
          reviewerNote: null,
        }),
        publish: async () => assert.fail("this probe stops at launch preparation"),
        archive: async () => ({ outcome: "applied" }),
      },
    });
    t.after(() => spawner.close());
    const recoveries = await spawner.adopt();
    assert.equal(recoveries[0]?.outcome, "failed");
    assert.ok(diagnostics.some((entry) => (entry as { event?: string }).event === "runtime_recovery_failed"));
    const action = {
      prompt: "admit",
      cwd: { scope: "repo-root" },
      dispatchKey: `probe-${mission}`,
      ...(mission === "review"
        ? {
            role: "reviewer",
            taskId: "task-review",
            executionId: "execution-review",
            reviewTarget: { kind: "task", taskId: "task-review", executionId: "execution-review", digest: "digest" },
          }
        : {}),
    };
    await assert.rejects(spawner.spawn({ ...action, runtimeInstanceId: definition.instanceId }, binding), {
      code: "runtime_recovery_pending",
    });
    await assert.rejects(spawner.spawn(action, binding), admitted);
    assert.deepEqual(preparedInstances, [healthyId]);
    assert.equal(f.session.outcome, null, "automatic selection leaves the failed session unresolved");
    await cancelRuntime(f.context, { runtimeSessionId, ruling: "Owner abandons the missing dispatch" }, binding);
    assert.equal(f.session.outcome, "unknown");
    await assert.rejects(
      spawner.spawn(
        { ...action, dispatchKey: `${action.dispatchKey}-after-ruling`, runtimeInstanceId: definition.instanceId },
        binding,
      ),
      admitted,
    );
    assert.deepEqual(preparedInstances, [healthyId, definition.instanceId]);
  });
}

test("center owner explicitly rules on an unreachable edge dispatch without probing its remote PID", async (t) => {
  const f = fixture(t);
  f.owner.processGroupPid = process.pid;
  const context = { ...f.context, input: { ...f.context.input, runtimeNode: undefined } };
  const owner: RuntimeBinding = { actor: { principal: binding.actor.principal, executor: null }, source: "local" };
  await assert.rejects(cancelRuntime(context, { runtimeSessionId }, owner), { code: "execution_scope_mismatch" });
  const receipt = await cancelRuntime(
    context,
    { runtimeSessionId, ruling: "Edge unreachable; abandon explicitly." },
    owner,
  );
  assert.equal(receipt.detail, "ruling_resolved");
  assert.equal(f.published.length, 1);
  assert.equal(f.published[0]!.payload.reasonCode, "ruling_resolved");
  assert.deepEqual(f.published[0]!.actor, owner.actor);
  assert.deepEqual(f.published[0]!.source, binding.source);
  const result = JSON.parse(f.published[0]!.body!);
  assert.equal(result.disposition, "abandoned_unproven");
  assert.equal(result.processStop, "unproven");
  assert.deepEqual(result.actor, owner.actor);
});

for (const condition of ["foreign-person", "worker-credential", "stream", "active-owner"] as const) {
  test(`center ruling still refuses ${condition}`, async (t) => {
    const f = fixture(t);
    const context = { ...f.context, input: { ...f.context.input, runtimeNode: undefined } };
    let owner = { actor: { principal: binding.actor.principal, executor: null }, source: "local" as const };
    if (condition === "foreign-person")
      owner = { ...owner, actor: { principal: { personId: "foreign" }, executor: null } };
    if (condition === "worker-credential") Object.assign(owner, { executionPrincipal: { dispatchId } });
    if (condition === "stream")
      openDispatchStream(f.rootDir, {
        dispatchId,
        runtimeSessionId,
        taskId: null,
        executionId: null,
        instanceId: definition.instanceId,
        startedAt: now,
        binding,
      });
    if (condition === "active-owner")
      context.processes.set(runtimeSessionId, {
        process: { terminate: () => assert.fail("must not terminate a local owner") },
      } as never);
    await assert.rejects(cancelRuntime(context, { runtimeSessionId, ruling: "Unreachable edge." }, owner), {
      code:
        condition === "active-owner" || condition === "stream"
          ? "runtime_ruling_not_allowed"
          : "execution_scope_mismatch",
    });
    assert.deepEqual(f.published, []);
  });
}

test("a center admin can settle an unreachable edge orphan with a separate audit reason", async (t) => {
  const f = fixture(t),
    remote = f.context.input.remote!,
    actor = { principal: { personId: "admin" }, executor: null },
    reason = "The original directory identity was deleted.",
    ruling = "The execution edge is unreachable and has no local owner.";
  f.owner.processGroupPid = process.pid;
  const context = {
    ...f.context,
    input: { ...f.context.input, runtimeNode: undefined, remote: undefined },
    requiredRuntimeProjection: () => ({
      readDispatchLifecycle: remote.readDispatchLifecycle,
      readRuntimeDispatch: () => f.owner,
      readRuntimeSession: () => f.session,
      readRuntimeSessionEventsByType: () => [
        { type: "runtime_session_liveness_changed", source: f.owner.source, payload: { processGroupPid: process.pid } },
      ],
    }),
  } as unknown as RuntimeSpawnerContext;
  const admin = {
    actor,
    source: "local",
    authorizationDecision: { outcome: "allowed" },
    identityAuthorization: {
      session: { personId: actor.principal.personId },
      center: async () => ({
        accessToken: "fixture",
        provider: {
          readPeople: async () => [{ userId: "admin-user", personId: "admin", username: "admin" }],
          readGrants: async () => [{ groupId: "admin", resource: context.input.repoId, userIds: ["admin-user"] }],
        },
      }),
    },
  } as RepoCellBinding;
  await assert.rejects(cancelRuntime(context, { runtimeSessionId, ruling }, admin), {
    code: "execution_scope_mismatch",
  });
  const receipt = await cancelRuntime(context, { runtimeSessionId, reason, ruling }, admin);
  assert.equal(receipt.detail, "ruling_resolved");
  assert.deepEqual(
    f.published.map(({ type }) => type),
    ["runtime_session_outcome_observed"],
  );
  const event = f.published[0]!;
  assert.deepEqual(event.source, f.owner.source);
  assert.deepEqual(event.actor, actor);
  const body = JSON.parse(event.body!);
  assert.equal(body.reason, ruling);
  assert.equal(body.processStop, "unproven");
  assert.deepEqual(body.orphanRecovery, { originalPersonId: "owner", adminPersonId: "admin", reason });
});

test("owner --ruling breaks recovery deadlock on an unrecoverable process_lost live stream, archives it, and releases instance capacity", async (t) => {
  const f = fixture(t),
    ports = scheduleRuntimePorts();
  openDispatchStream(f.rootDir, {
    dispatchId,
    runtimeSessionId,
    taskId: null,
    executionId: null,
    instanceId: definition.instanceId,
    startedAt: now,
    dispatchOpId: "pre-pid-crash-deadlock",
    kindId: "codex",
    permissionMode: null,
    cwd: f.rootDir,
    prompt: "Pre-PID crash test",
    model: definition.model,
    reasoningEffort: null,
    fast: false,
    binding,
    evidenceTrackingVersion: 1,
  });
  const admitted = Object.assign(new Error("instance reached launch preparation after ruling"), {
    code: "fixture_admitted",
  });
  const preparedInstances: string[] = [];
  const spawner = makeRuntimeSpawner({
    rootDir: f.rootDir,
    repoId: "missing-dispatch-ruling",
    daemonGeneration: 1,
    runtimeNode: { nodeId: "node-a" },
    runtimeDaemonRoute: {
      userRoot: path.join(f.rootDir, ".user"),
      daemonId: "test",
      endpoint: path.join(f.rootDir, "runtime-process-lost-ruling.sock"),
    },
    now: () => now,
    stream: { publish: () => ({}) as never },
    runtimeInstances: () => ports.runtimeInstances(),
    readSettings: () => ({ runtime: { allowedInstances: [definition.instanceId] } }) as never,
    prepareLaunch: async (instanceId) => {
      preparedInstances.push(instanceId);
      throw admitted;
    },
    schedule: () => undefined,
    remote: {
      ...f.context.input.remote!,
      readDispatchLifecycle: async (query: DispatchLifecycleQuery) => {
        const mapped =
          query.by === "dispatch" && query.dispatchIds.includes(dispatchId)
            ? ({ by: "session", runtimeSessionId } as const)
            : query;
        const read = await f.context.input.remote!.readDispatchLifecycle(mapped);
        if (read.status !== "ready") return read;
        return {
          ...read,
          rows: read.rows.map((row) => ({
            ...row,
            policy: { ...row.policy, canAdoptProcess: true },
          })),
        };
      },
      existing: async () => null,
      taskContext: async () => assert.fail("non-task dispatch does not read task context"),
      publish: async (event: {
        readonly type: string;
        readonly payload: Record<string, unknown>;
        readonly opId: string;
        readonly resultBody?: string;
      }) => {
        await f.context.publishRuntimeEvent(
          event.type as never,
          event.payload as never,
          event.opId,
          binding,
          event.resultBody,
        );
        return {
          event: { type: event.type, payload: event.payload },
          receipt: { outcome: "applied" },
        };
      },
      archive: async () => ({ outcome: "applied" }),
    },
  });
  t.after(() => spawner.close());

  // 1. Daemon restart adoption observes no recorded PID, appends process_lost, and fails closed with runtime_recovery_pending.
  const firstAdopt = await spawner.adopt();
  assert.equal(firstAdopt[0]?.outcome, "failed");
  assert.equal((firstAdopt[0]?.error as { code?: string })?.code, "runtime_recovery_pending");
  assert.match((firstAdopt[0]?.error as { message?: string })?.message ?? "", /--ruling/u);
  const processLostAfterAdopt =
    readDispatchStreamSummary(f.rootDir, dispatchId)?.records.filter((record) => record.kind === "process_lost")
      .length ?? 0;
  assert.equal(processLostAfterAdopt, 1, "adoption must record process_lost");

  // 2. Instance capacity is blocked while the unrecoverable attempt remains open.
  const spawnAction = {
    prompt: "admit after deadlock",
    cwd: { scope: "repo-root" },
    dispatchKey: "deadlock-probe",
    runtimeInstanceId: definition.instanceId,
  };
  await assert.rejects(spawner.spawn(spawnAction, binding), { code: "runtime_recovery_pending" });

  // 3. Plain cancel without --ruling stays fail-closed.
  await assert.rejects(spawner.cancel({ runtimeSessionId }, binding), { code: "runtime_recovery_pending" });
  assert.notEqual(findLiveDispatchStreamPath(f.rootDir, dispatchId), null);

  // 4. Explicit owner --ruling settles as ruling_resolved, archives the live stream, and immediately unblocks instance capacity.
  const receipt = await spawner.cancel(
    { runtimeSessionId, ruling: "Owner abandons unrecoverable pre-PID dispatch" },
    binding,
  );
  assert.equal(receipt.detail, "ruling_resolved");
  assert.equal(f.session.outcome, "unknown");
  assert.equal(findLiveDispatchStreamPath(f.rootDir, dispatchId), null, "dead live stream must be archived");

  // 5. Repeated --ruling is idempotent.
  const repeated = await spawner.cancel(
    { runtimeSessionId, ruling: "Owner abandons unrecoverable pre-PID dispatch" },
    binding,
  );
  assert.equal(repeated.detail, "already-exited");
  assert.equal(f.published.filter((event) => event.type === "runtime_session_outcome_observed").length, 1);

  // 6. Subsequent spawn on the SAME instance succeeds (reaches launch preparation) and re-adopt appends no new process_lost.
  await assert.rejects(
    spawner.spawn({ ...spawnAction, dispatchKey: "deadlock-probe-after-ruling" }, binding),
    admitted,
  );
  assert.deepEqual(preparedInstances, [definition.instanceId]);
  await spawner.adopt();
  assert.equal(findLiveDispatchStreamPath(f.rootDir, dispatchId), null);
});

// Consolidated verbatim from packages/daemon/test/runtime-escalation-resolve.integration.test.ts
describe("runtime-escalation-resolve", () => {
  const definition = definitionImported1;
  const rulingRuntimeInstances = () => [
    {
      schemaVersion: 2 as const,
      instanceId: definition.instanceId,
      name: "Ruling worker",
      kindId: definition.kindId,
      installationId: definition.installationId,
      providerId: definition.providerId,
      models: [definition.model],
      defaultModel: definition.model,
      enabled: true,
      permissionMode: "workspace-write" as const,
      codex: {},
      authMode: definition.authMode,
      authState: "configured" as const,
      authReadiness: { status: "ready" as const, code: null, hint: null },
      isolationState: "enforced" as const,
    },
  ];
  const prepareRulingLaunch = async (
    _instance: unknown,
    request: { readonly cwd: string; readonly prompt: string },
  ) => ({
    definition,
    installation,
    executablePath: installation.executablePath,
    args: [],
    env: process.env,
    cwd: request.cwd,
    prompt: request.prompt,
  });
  for (const interrupted of [false, true])
    test(`self escalation resolves and redispatches ${interrupted ? "after an interrupted resolution" : "with a worker-edited explainer on a center-enabled local repository"}`, async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-escalation-resolve-")),
        repoId = "escalation-resolve",
        taskId = "task-escalation-resolve",
        ceo = withPolicyGroup(
          { actor: { principal: { personId: "person-escalation" }, executor: null }, source: "local" as const },
          "admin",
        ),
        worker = fixtureRuntimeProcess(t);
      t.after(() => removeTempRepository(root));
      initIngressRepo(root, 0);
      let credential: string | undefined,
        conflictDocument: { logical: string; absolute: string; workspace: string } | undefined,
        resolutionConflictInjected = false,
        continuedPrompt = "",
        cleanupStarted!: () => void,
        allowCleanup!: () => void;
      const cleaning = new Promise<void>((resolve) => (cleanupStarted = resolve)),
        cleanupAllowed = new Promise<void>((resolve) => (allowCleanup = resolve)),
        events = () => makeTaskEventReader({ rootDir: root, repoId }).read().events;
      let failResolution = interrupted;
      const options: Parameters<typeof openBootstrappedRepoCell>[0] = {
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(root),
        ownerId: repoId,
        ledgerMode: interrupted ? "local" : "remote-center",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user"),
          daemonId: repoId,
          endpoint: path.join(root, ".daemon-user", "daemon.sock"),
        },
        killpoint: (point) => {
          if (
            interrupted &&
            point === "after_store_commit" &&
            !resolutionConflictInjected &&
            conflictDocument !== undefined &&
            events().some(
              (event) =>
                event.schema === "doc-event/v1" &&
                event.payload.changes.some((change) => change.path === conflictDocument!.logical),
            )
          ) {
            mkdirSync(path.dirname(conflictDocument.absolute), { recursive: true });
            writeFileSync(conflictDocument.absolute, "Concurrent local resolution edit\n");
            resolutionConflictInjected = true;
          }
          if (
            point === "after_store_commit" &&
            failResolution &&
            events().some(
              (event) =>
                event.type === "runtime_session_outcome_observed" && event.payload.reasonCode === "ruling_resolved",
            )
          ) {
            failResolution = false;
            throw new Error("injected interruption after ruling acceptance");
          }
        },
        runtimeInstances: rulingRuntimeInstances,
        prepareRuntimeLaunch: prepareRulingLaunch,
        runtimeLaunch: (prepared, persistence) => {
          credential = prepared.env.HARNESS_EXECUTION_CREDENTIAL;
          continuedPrompt = prepared.prompt;
          return {
            pid: worker.pid,
            onOutput: (listener) =>
              listener(`${JSON.stringify({ type: "thread.started", thread_id: "provider-ruling" })}\n`),
            onErrorOutput: () => undefined,
            onExit: () => undefined,
            // A command child is still returning its response. Full cleanup belongs to the deferred writer turn.
            terminate: () => undefined,
            terminateTree: async () => {
              cleanupStarted();
              await cleanupAllowed;
              await worker.terminateTree();
              recordStoppedFixtureContainment(persistence, worker.pid);
            },
          };
        },
      };
      let cell = await openBootstrappedRepoCell(options);
      try {
        const created = await cell.run(
          { kind: "task-create", taskId, title: "Ruling resume", presetId: "docs-task" },
          ceo,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        if (interrupted) await waitForFixturePublication(cell, created.opId, ceo);
        else {
          await cell.settlePendingMaterialization("read docs-task scaffold");
          assert.equal(cell.status().receiptFollowers?.git, undefined);
        }
        await realizeTaskPlanFixture(
          root,
          String((created as Record<string, unknown>).packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, ceo),
          "Ruling resume",
        );
        const packagePath = String((created as Record<string, unknown>).packagePath),
          authoredPackagePath = packagePath.replace(/^harness\//u, "");
        assert.equal((await cell.run({ kind: "task-start", taskId }, ceo)).outcome, "applied");
        const spawned = await cell.spawnRuntime(
            {
              runtimeInstanceId: definition.instanceId,
              taskId,
              cwd: { scope: "repo-root" },
              prompt: "Ask the owner",
              dispatchKey: "first",
            },
            ceo,
          ),
          dispatchId = String(spawned.dispatchId),
          runtimeSessionId = String(spawned.runtimeSessionId);
        const authoredRoot = resolveHarnessLayout(root).authoredRoot,
          conflictLogicalPath = interrupted
            ? `${authoredPackagePath}/artifacts/rulings/${dispatchId}.resolution.md`
            : `${authoredPackagePath}/artifacts/explainer.html`,
          conflictAbsolutePath = path.join(authoredRoot, ...conflictLogicalPath.split("/"));
        conflictDocument = {
          logical: conflictLogicalPath,
          absolute: conflictAbsolutePath,
          workspace: path.relative(root, conflictAbsolutePath).split(path.sep).join("/"),
        };
        if (!interrupted) writeFileSync(conflictDocument.absolute, "<p>In-progress worker notes</p>\n");
        const followerConflictPath = interrupted ? conflictDocument.workspace : conflictDocument.logical;
        assert.ok(credential);
        const principal = await authenticateRuntimeExecutionCredential(await policyTestCenter(), credential);
        assert.ok(principal);
        const escalated = await cell.run(
          {
            kind: "task-escalate",
            taskId,
            question: "May I change this boundary?",
            options: ["Keep the boundary", "Change it"],
          },
          {
            ...ceo,
            actor: {
              principal: ceo.actor.principal,
              executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
            },
            executionPrincipal: principal,
          },
        );
        assert.equal(escalated.outcome, "applied", JSON.stringify(escalated));
        await cleaning;
        // A provider exit record is not an OS process-group stop proof.
        appendRuntimeWorkerRecord(root, dispatchId, { kind: "process_exit", exitCode: null, signal: "SIGTERM" });
        const observed = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
        assert.equal(observed.session.liveness, "live", "the still-running group must not read as exited");
        const selfAnswer = "The worker cannot approve this answer.",
          selfRuling = cell.runtimeIngress(
            {
              kind: "event",
              type: "runtime_session_outcome_observed",
              opId: "worker-self-ruling",
              payload: {
                runtimeSessionId,
                dispatchId,
                outcome: "stopped",
                exitCode: null,
                reasonCode: "ruling_resolved",
                resultRef: `artifact:runtime-result/sha256/${sha256Text(selfAnswer)}`,
                result: {
                  sha256: sha256Text(selfAnswer),
                  size: Buffer.byteLength(selfAnswer),
                  mediaType: "text/plain; charset=utf-8",
                },
              },
              resultBody: selfAnswer,
            },
            {
              ...ceo,
              executionPrincipal: principal,
              actor: {
                principal: ceo.actor.principal,
                executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
              },
            },
          );
        const resolving = cell.run(
          { kind: "task-escalation-resolve", taskId, dispatchId, answer: "Keep the boundary." },
          ceo,
        );
        // Give the competing command its own microtask turn while complete-tree cleanup is held.
        await new Promise<void>((resolve) => setImmediate(resolve));
        allowCleanup();
        const denied = await selfRuling;
        assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
        assert.equal(denied.code, "execution_credential_rejected", JSON.stringify(denied));
        let resolved = await resolving;
        if (interrupted) {
          assert.equal(resolved.outcome, "pending", JSON.stringify(resolved));
          assert.equal(resolved.code, "publication_indeterminate", JSON.stringify(resolved));
          assert.equal(resolved.evidence, "publication-cut:indeterminate", JSON.stringify(resolved));
          const accepted = events().findLast(
            (event) =>
              event.type === "runtime_session_outcome_observed" && event.payload.reasonCode === "ruling_resolved",
          );
          assert.ok(accepted, "the fault is after canonical ruling acceptance");
          assert.equal(
            resolved.opId,
            accepted.opId,
            "the interrupted resolution fault must originate from the ruling_resolved acceptance",
          );
          const blocked = await cell.run({ kind: "task-show", taskId }, ceo);
          assert.equal(JSON.parse(String(blocked.evidence)).task.status, "blocked", "fault precedes Task recovery");
          await cell.close();
          cell = await openBootstrappedRepoCell(options);
          const beforeReplay = events().length;
          resolved = await cell.run(
            { kind: "task-escalation-resolve", taskId, dispatchId, answer: "Keep the boundary." },
            ceo,
          );
          assert.equal(events().length, beforeReplay + 1, "resume writes only the unfinished Task transition");
        }
        assert.equal(resolved.outcome, "applied", JSON.stringify(resolved));
        const beforeDuplicate = events().length,
          duplicate = await cell.run(
            { kind: "task-escalation-resolve", taskId, dispatchId, answer: "Keep the boundary." },
            ceo,
          );
        assert.equal(duplicate.outcome, "applied", JSON.stringify(duplicate));
        assert.equal(events().length, beforeDuplicate, "a completed answer is replayed without another write");
        const conflicting = await cell.run(
          { kind: "task-escalation-resolve", taskId, dispatchId, answer: "Change the boundary." },
          ceo,
        );
        assert.equal(conflicting.code, "invalid_escalation_resolution", "a recovered answer remains immutable");
        const outcomes = events().filter((event) => event.type === "runtime_session_outcome_observed");
        assert.equal(outcomes.length, 2, "the refused worker answer must not append an outcome");
        assert.equal(
          outcomes[1]!.payload.resultRef,
          outcomes[0]!.payload.resultRef,
          "owner resolution preserves the stopped attempt's result",
        );
        assert.deepEqual(
          outcomes[1]!.payload.runtimeMetrics,
          outcomes[0]!.payload.runtimeMetrics,
          "owner resolution preserves its usage evidence",
        );
        const lifecycle = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
        assert.equal(lifecycle.status, "ready");
        if (lifecycle.status === "ready") {
          assert.equal(lifecycle.rows[0]?.groupPhase, "closed");
          assert.equal(lifecycle.rows[0]?.policy.canResolveRuling, false);
          assert.equal(lifecycle.rows[0]?.policy.canRecover, true);
        }
        const reblocked = await cell.run(
          { kind: "task-transition", taskId, status: "blocked", reason: "A later independent owner decision." },
          ceo,
        );
        assert.equal(reblocked.outcome, "applied", JSON.stringify(reblocked));
        const beforeOldAnswer = events().length;
        assert.equal(
          (await cell.run({ kind: "task-escalation-resolve", taskId, dispatchId, answer: "Keep the boundary." }, ceo))
            .outcome,
          "applied",
        );
        assert.equal(events().length, beforeOldAnswer, "an old answer cannot reopen a later owner block");
        const stillBlocked = await cell.run({ kind: "task-show", taskId }, ceo);
        assert.equal(JSON.parse(String(stillBlocked.evidence)).task.status, "blocked");
        assert.equal(
          (
            await cell.run(
              { kind: "task-transition", taskId, status: "planned", reason: "Owner clears the later decision." },
              ceo,
            )
          ).outcome,
          "applied",
        );
        await cell.settlePendingMaterialization("observe the authored task package after resolution");
        const localBeforeRestore = readFileSync(conflictDocument.absolute, "utf8");
        const followerAfterResolution = cell.status().receiptFollowers;
        assert.equal(followerAfterResolution?.worktree.status, "pending", JSON.stringify(followerAfterResolution));
        assert.ok(
          followerAfterResolution?.worktree.conflicts?.includes(followerConflictPath),
          JSON.stringify(followerAfterResolution),
        );
        await assert.rejects(
          cell.spawnRuntime(
            {
              runtimeInstanceId: definition.instanceId,
              taskId,
              cwd: { scope: "repo-root" },
              dispatchKey: "after-answer-before-materialize",
            },
            ceo,
          ),
          (error: unknown) =>
            error instanceof Error &&
            error.message.includes(`local materialization conflicts at ${conflictDocument.workspace}`) &&
            error.message.includes(`ha doc materialize --path ${conflictDocument.workspace}`),
        );
        const materialized = await cell.run(
          { kind: "doc-materialize", pathCoordinate: "workspace", paths: [conflictDocument.workspace] },
          ceo,
        );
        assert.equal(materialized.outcome, "applied", JSON.stringify(materialized));
        const { settlements } = materializeReport(materialized.evidence);
        const saved = settlements.find((row) => row.path === conflictDocument!.workspace);
        assert.ok(saved?.copy, "the worker's local edit has a preserved copy");
        assert.equal(readFileSync(path.join(root, saved.copy), "utf8"), localBeforeRestore);
        const rejected = await Promise.allSettled([
          cell.spawnRuntime(
            {
              dispatchId,
              dispatchKey: "rejected-resume",
              taskId,
              runtimeInstanceId: definition.instanceId,
              prompt: "Resume under the answered execution",
            },
            ceo,
          ),
        ]);
        assert.equal(
          events().filter((event) => event.type === "runtime_dispatch_requested").length,
          1,
          "a rejected resume must not synthesize a dispatch without a RuntimeSession",
        );
        assert.equal(rejected[0]?.status, "rejected");
        if (rejected[0]?.status === "rejected")
          assert.equal(rejected[0].reason.code, "runtime_resume_binding_mismatch", rejected[0].reason.message);
        const afterRestore = cell.status().receiptFollowers;
        assert.ok(afterRestore?.worktree.cut);
        assert.ok(!afterRestore.worktree.conflicts?.includes(followerConflictPath), JSON.stringify(afterRestore));
        const next = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            taskId,
            cwd: { scope: "repo-root" },
            ...(interrupted ? { prompt: "Continue" } : {}),
            dispatchKey: "after-answer",
          },
          ceo,
        );
        assert.equal(next.outcome, "applied", JSON.stringify(next));
        assert.match(continuedPrompt, /Owner answer to worker escalation .*Keep the boundary\./u);
        assert.ok(continuedPrompt.includes("May I change this boundary?"));
        assert.ok(continuedPrompt.includes("person-escalation"));
        const readSet = await cell.run({ kind: "task-read-set", taskId }, ceo);
        assert.equal(readSet.outcome, "applied", JSON.stringify(readSet));
        const context = JSON.parse(String(readSet.evidence));
        assert.equal(context.escalations.length, 1);
        assert.equal(context.escalations[0].question, "May I change this boundary?");
        assert.equal(context.escalations[0].answer, "Keep the boundary.");
        assert.equal(context.escalations[0].actor.principal.personId, "person-escalation");
        assert.ok(Number.isFinite(Date.parse(context.escalations[0].answeredAt)));
        assert.equal(events().filter((event) => event.type === "runtime_dispatch_requested").length, 2);
        const status = await cell.run({ kind: "task-show", taskId }, ceo),
          snapshot = JSON.parse(String(status.evidence));
        assert.equal(status.revision, snapshot.revision, "the displayed revision is the mutation expected-version");
        await waitForArrival(async () => {
          const read = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
          return read.session.activity.outcome === "stopped" ? true : null;
        }, watchDirectoryArrival(root));
      } finally {
        allowCleanup();
        await cell.close();
      }
    });

  test("dispatch and session creation commit together and an invalid start publishes neither", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-dispatch-session-atomic-")),
      repoId = "dispatch-session-atomic";
    t.after(() => removeTempRepository(root));
    initIngressRepo(root, 0);
    const ceo = withPolicyGroup(
        { actor: { principal: { personId: "person-atomic" }, executor: null }, source: "local" as const },
        "admin",
      ),
      cell = await openBootstrappedRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(root),
        ownerId: repoId,
      });
    try {
      const artifact = runtimeDefinitionSnapshotArtifact(definition),
        ingress = (dispatchKey: string, launchGeneration: number) =>
          cell.runtimeIngress(
            {
              kind: "event",
              type: "runtime_dispatch_requested",
              opId: `atomic-${dispatchKey}`,
              payload: {
                ...runtimeDispatchIdentity(repoId, dispatchKey),
                instanceId: definition.instanceId,
                installationId: definition.installationId,
                kindId: definition.kindId,
                dispatchKey,
                definitionSnapshotRef: artifact.ref,
                definitionSnapshot: definition,
              },
              resultBody: artifact.body,
              dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration },
            },
            ceo,
          ),
        dispatches = () =>
          makeTaskEventReader({ rootDir: root, repoId })
            .read()
            .events.filter((event) => event.type === "runtime_dispatch_requested");
      await assert.rejects(ingress("invalid", -1), { code: "invalid_runtime_event" });
      assert.deepEqual(dispatches(), [], "a refused start leaves no admitted dispatch");
      assert.equal((await ingress("valid", 1)).outcome, "applied");
      const id = runtimeDispatchIdentity(repoId, "valid").runtimeSessionId,
        session = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId: id });
      assert.equal(session.session.runtimeSessionId, id);
      assert.equal(dispatches().length, 1);
    } finally {
      await cell.close();
    }
  });

  test("a blocked task can rejoin its active execution and resolve the owner ruling", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-escalation-already-active-")),
      repoId = "escalation-already-active",
      taskId = "task-escalation-active",
      ceo = withPolicyGroup(
        { actor: { principal: { personId: "person-escalation" }, executor: null }, source: "local" as const },
        "admin",
      ),
      worker = fixtureRuntimeProcess(t);
    t.after(() => removeTempRepository(root));
    initIngressRepo(root, 0);
    let credential: string | undefined;
    const cell = await openBootstrappedRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(root),
      ownerId: repoId,
      runtimeDaemonRoute: {
        userRoot: path.join(root, ".daemon-user"),
        daemonId: repoId,
        endpoint: path.join(root, ".daemon-user", "daemon.sock"),
      },
      runtimeInstances: rulingRuntimeInstances,
      prepareRuntimeLaunch: prepareRulingLaunch,
      runtimeLaunch: (prepared, persistence) => {
        credential = prepared.env.HARNESS_EXECUTION_CREDENTIAL;
        return {
          pid: worker.pid,
          onOutput: (listener) =>
            listener(`${JSON.stringify({ type: "thread.started", thread_id: "provider-ruling-active" })}\n`),
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
          terminateTree: async () => {
            await worker.terminateTree();
            recordStoppedFixtureContainment(persistence, worker.pid);
          },
        };
      },
    });
    try {
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Active escalation resolve", presetId: "docs-task" },
        ceo,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, ceo);
      await realizeTaskPlanFixture(
        root,
        String((created as Record<string, unknown>).packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, ceo),
        "Active escalation resolve",
      );
      assert.equal((await cell.run({ kind: "task-start", taskId }, ceo)).outcome, "applied");
      const spawned = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            taskId,
            cwd: { scope: "repo-root" },
            prompt: "Ask the owner",
            dispatchKey: "escalate-before-manual-unblock",
          },
          ceo,
        ),
        dispatchId = String(spawned.dispatchId),
        runtimeSessionId = String(spawned.runtimeSessionId);
      assert.ok(credential);
      const principal = await authenticateRuntimeExecutionCredential(await policyTestCenter(), credential);
      assert.ok(principal);
      const escalated = await cell.run(
        { kind: "task-escalate", taskId, question: "Need ruling", options: ["Proceed"] },
        {
          ...ceo,
          actor: {
            principal: ceo.actor.principal,
            executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
          },
          executionPrincipal: principal,
        },
      );
      assert.equal(escalated.outcome, "applied", JSON.stringify(escalated));
      // Wait until cancellation settles and the escalation enters awaiting_ruling (canResolveRuling=true).
      await waitForArrival(async () => {
        const read = await cell.run({ kind: "task-show", taskId }, ceo);
        const lc = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
        return JSON.parse(String(read.evidence)).task.status === "blocked" &&
          lc.status === "ready" &&
          lc.rows[0]?.policy.canResolveRuling === true
          ? true
          : null;
      }, watchDirectoryArrival(root));
      // The awaiting-ruling state leaves the current execution active while the task is blocked.
      // The owner must be able to rejoin that exact execution without manually changing task status.
      const blocked = JSON.parse(String((await cell.run({ kind: "task-show", taskId }, ceo)).evidence)),
        activeExecution = blocked.executions.find((execution: { state: string }) => execution.state === "active");
      assert.ok(activeExecution, "awaiting_ruling retains the current active execution");
      const rejoined = await cell.run({ kind: "task-start", taskId, executionId: activeExecution.executionId }, ceo);
      assert.equal(rejoined.outcome, "applied", JSON.stringify(rejoined));
      const implicitRejoin = await cell.run({ kind: "task-start", taskId }, ceo);
      assert.equal(implicitRejoin.outcome, "no_changes", JSON.stringify(implicitRejoin));

      const resolved = await cell.run(
        { kind: "task-escalation-resolve", taskId, dispatchId, answer: "Proceed as planned." },
        ceo,
      );
      assert.equal(resolved.outcome, "applied", JSON.stringify(resolved));
      const readSet = await cell.run({ kind: "task-read-set", taskId }, ceo),
        context = JSON.parse(String(readSet.evidence));
      assert.equal(readSet.outcome, "applied", JSON.stringify(readSet));
      assert.equal(context.escalations[0]?.answer, "Proceed as planned.");
      assert.ok(
        context.escalations[0]?.resolutionPath.endsWith(`/artifacts/rulings/${dispatchId}.resolution.md`),
        JSON.stringify(context.escalations[0]),
      );
      const after = JSON.parse(String((await cell.run({ kind: "task-show", taskId }, ceo)).evidence));
      assert.equal(after.task.status, "active", "rejoining the round already unblocks the task");
      assert.ok(after.lease, "the owner lease remains available for the task command");
      const followUp = await cell.run(
        {
          kind: "task-create",
          taskId: "task-post-resolve-health",
          title: "Cell stays writable",
          presetId: "docs-task",
        },
        ceo,
      );
      assert.equal(followUp.outcome, "applied", "repo cell must stay writable and never degrade to unavailable");
    } finally {
      await cell.close();
    }
  });

  test("escalation resolve on a manually unblocked unleased active task preserves active status instead of reverting to planned", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-escalation-nested-reject-")),
      repoId = "escalation-nested-reject",
      taskId = "task-escalation-review-blocked",
      ceo = withPolicyGroup(
        { actor: { principal: { personId: "person-escalation" }, executor: null }, source: "local" as const },
        "admin",
      ),
      worker = fixtureRuntimeProcess(t);
    t.after(() => removeTempRepository(root));
    initIngressRepo(root, 0);
    let credential: string | undefined;
    const cell = await openBootstrappedRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(root),
      ownerId: repoId,
      runtimeDaemonRoute: {
        userRoot: path.join(root, ".daemon-user"),
        daemonId: repoId,
        endpoint: path.join(root, ".daemon-user", "daemon.sock"),
      },
      runtimeInstances: rulingRuntimeInstances,
      prepareRuntimeLaunch: prepareRulingLaunch,
      runtimeLaunch: (prepared, persistence) => {
        credential = prepared.env.HARNESS_EXECUTION_CREDENTIAL;
        return {
          pid: worker.pid,
          onOutput: (listener) =>
            listener(`${JSON.stringify({ type: "thread.started", thread_id: "provider-ruling-review" })}\n`),
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
          terminateTree: async () => {
            await worker.terminateTree();
            recordStoppedFixtureContainment(persistence, worker.pid);
          },
        };
      },
    });
    try {
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Review blocked escalation", presetId: "docs-task" },
        ceo,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await waitForFixturePublication(cell, created.opId, ceo);
      await realizeTaskPlanFixture(
        root,
        packagePath,
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, ceo),
        "Review blocked escalation",
      );
      assert.equal((await cell.run({ kind: "task-start", taskId }, ceo)).outcome, "applied");
      const spawned = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            taskId,
            cwd: { scope: "repo-root" },
            prompt: "Ask the owner",
            dispatchKey: "escalate-before-review-block",
          },
          ceo,
        ),
        dispatchId = String(spawned.dispatchId),
        runtimeSessionId = String(spawned.runtimeSessionId);
      assert.ok(credential);
      const principal = await authenticateRuntimeExecutionCredential(await policyTestCenter(), credential);
      assert.ok(principal);
      assert.equal(
        (
          await cell.run(
            { kind: "task-escalate", taskId, question: "Need review ruling", options: ["Proceed"] },
            {
              ...ceo,
              actor: {
                principal: ceo.actor.principal,
                executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
              },
              executionPrincipal: principal,
            },
          )
        ).outcome,
        "applied",
      );
      await waitForArrival(async () => {
        const read = await cell.run({ kind: "task-show", taskId }, ceo);
        const lc = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
        return JSON.parse(String(read.evidence)).task.status === "blocked" &&
          lc.status === "ready" &&
          lc.rows[0]?.policy.canResolveRuling === true
          ? true
          : null;
      }, watchDirectoryArrival(root));
      // Operator manually unblocks (blocked -> active) without acquiring a lease. Resolving the awaiting
      // escalation must record the answer without silently reverting the active task back to planned.
      assert.equal(
        (await cell.run({ kind: "task-transition", taskId, status: "active", reason: "Manual unblock" }, ceo)).outcome,
        "applied",
      );
      const resolved = await cell.run(
        { kind: "task-escalation-resolve", taskId, dispatchId, answer: "Continue active round." },
        ceo,
      );
      assert.equal(resolved.outcome, "applied", JSON.stringify(resolved));
      const after = JSON.parse(String((await cell.run({ kind: "task-show", taskId }, ceo)).evidence));
      assert.equal(after.task.status, "active", "resolving an escalation must not revert an unblocked active task");
      const lcAfter = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
      assert.equal(lcAfter.status, "ready");
      if (lcAfter.status === "ready") assert.equal(lcAfter.rows[0]?.policy.canResolveRuling, false);
      const replay = await cell.run(
        { kind: "task-escalation-resolve", taskId, dispatchId, answer: "Continue active round." },
        ceo,
      );
      assert.equal(replay.outcome, "applied", "idempotent replay must still succeed");
      const followUp = await cell.run(
        {
          kind: "task-create",
          taskId: "task-post-unleased-resolve-health",
          title: "Cell stays writable after unleased active resolve",
          presetId: "docs-task",
        },
        ceo,
      );
      assert.equal(followUp.outcome, "applied", "repo cell must stay writable and never degrade to unavailable");
    } finally {
      await cell.close();
    }
  });
});

// Consolidated verbatim from packages/daemon/test/runtime-dispatch-evidence.integration.test.ts
describe("runtime-dispatch-evidence", () => {
  const definition = definitionImported1;
  test(
    "an abnormal dispatch keeps its evidence readable after the dispatches cache is purged",
    { timeout: process.platform === "win32" ? 90_000 : 30_000 },
    async (context) => {
      const settlementErrors: string[] = [];
      context.mock.method(console, "error", (...args: unknown[]) => {
        settlementErrors.push(args.map(String).join(" "));
      });
      const root = mkdtempSync(path.join(tmpdir(), "ha-dispatch-evidence-")),
        providerHome = path.join(root, "provider-home"),
        providerSessionId = "provider-evidence";
      mkdirSync(providerHome, { recursive: true });
      initIngressRepo(root, process.getuid?.() ?? 0);
      let output: ((chunk: string, persisted?: boolean) => void) | undefined,
        exit: ((code: number | null) => void) | undefined;
      const cell = await openRepoCell({
        repoId: workspaceId("dispatch-evidence"),
        rootDir: canonicalRoot(root),
        ownerId: "dispatch-evidence-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user"),
          daemonId: "dispatch-evidence-test",
          endpoint: path.join(root, ".daemon-user", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Codex Evidence",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => ({
          definition,
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: { ...process.env, CODEX_HOME: providerHome },
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (_prepared, persistence) => ({
          ...fixtureRuntimeProcess(context, persistence),
          onOutput: (listener) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            exit = listener;
          },
        }),
      });
      let cellClosed = false;
      try {
        const binding = withPolicyGroup(
            { actor: { principal: { personId: "person-evidence" }, executor: null }, source: "local" as const },
            "admin",
          ),
          taskId = "task-dispatch-evidence",
          created = await cell.run(
            { kind: "task-create", taskId, title: "Dispatch evidence", presetId: "docs-task" },
            binding,
          );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        const packagePath = String((created as Record<string, unknown>).packagePath);
        await realizeTaskPlanFixture(
          root,
          packagePath,
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Dispatch evidence",
        );
        assert.equal((await cell.run({ kind: "task-start", taskId }, binding)).outcome, "applied");
        const receipt = await cell.spawnRuntime(
            {
              runtimeInstanceId: definition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Preserve the transport before it is compacted",
              taskId,
              dispatchKey: "forensics",
            },
            binding,
          ),
          dispatchId = String(receipt.dispatchId);
        assert.ok(output, "the runtime output listener must be attached");
        assert.ok(exit, "the runtime exit listener must be attached");
        output(
          [
            JSON.stringify({ type: "thread.started", thread_id: providerSessionId, request_id: "request-1" }),
            JSON.stringify({
              type: "item.completed",
              item: { type: "agent_message", text: "authorization: Bearer sk-provider-secret" },
            }),
            JSON.stringify({ type: "turn.failed", error: { message: "provider disconnected" } }),
          ]
            .map((record) => `${record}\n`)
            .join(""),
        );
        await waitForArrival(
          () => (readDispatchStreamSummary(root, dispatchId)?.providerSessionId === providerSessionId ? true : null),
          watchFileArrival(dispatchStreamPath(root, dispatchId)),
        );
        const rollout = path.join(
          providerHome,
          "sessions",
          "2026",
          "11",
          "05",
          `rollout-2026-11-05T00-00-00-${providerSessionId}.jsonl`,
        );
        mkdirSync(path.dirname(rollout), { recursive: true });
        writeFileSync(
          rollout,
          `${JSON.stringify({
            type: "session_meta",
            payload: { id: providerSessionId, token: "sk-provider-secret", turn_id: "turn-1" },
          })}\n`,
        );
        exit(1);
        const terminal = await waitForArrival(
          () => readDispatchStreamSummary(root, dispatchId)?.terminalOutcome ?? null,
          watchFileArrival(dispatchStreamPath(root, dispatchId)),
        );
        assert.ok(
          ["failed", "stopped", "unknown"].includes(terminal.payload.outcome),
          `abnormal settlement expected, got ${terminal.payload.outcome}`,
        );
        await waitForDurableValue(() =>
          makeTaskEventReader({ repoId: workspaceId("dispatch-evidence"), rootDir: root })
            .read()
            .events.some(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === String(receipt.runtimeSessionId),
            )
            ? true
            : null,
        );
        const evidenceDir = path.join(root, "harness", packagePath, "artifacts", "dispatches", dispatchId),
          streamPath = path.join(evidenceDir, "stream.jsonl"),
          rolloutPath = path.join(evidenceDir, "provider-rollout.jsonl"),
          tracePath = path.join(evidenceDir, "request-trace.json");
        // Join compaction after the canonical outcome, then wait for the archive's worktree publication.
        await cell.awaitRuntimeOutcome(String(receipt.runtimeSessionId));
        await cell.settlePendingMaterialization("runtime dispatch evidence");
        const streamBody = readFileSync(streamPath, "utf8"),
          rolloutBody = readFileSync(rolloutPath, "utf8"),
          traceBody = readFileSync(tracePath, "utf8");
        for (const body of [streamBody, rolloutBody, traceBody])
          assert.doesNotMatch(body, /sk-provider-secret/u, "no snapshot may carry the provider token");
        assert.match(traceBody, /request-1/u);
        assert.match(traceBody, /turn-1/u);
        assert.deepEqual(
          settlementErrors.filter((line) => /runtime-(?:archive|forensics)|ENOENT/u.test(line)),
          [],
          "settlement errors must fail this test instead of surviving as async noise",
        );
        // Close the cell before purging `.harness/cache` (same order as production repo-purge)
        // so Windows releases open SQLite handles under `.harness/cache` before rmSync runs.
        await cell.close();
        cellClosed = true;
        // The cache purge deletes the whole runtime/dispatches root, including the archived stream
        // that settlement just compacted. The evidence copy lives in the task package and survives.
        const removed = purgeRepoCache(root);
        assert.ok(removed.includes(".harness/runtime/dispatches"), JSON.stringify(removed));
        assert.equal(existsSync(path.join(root, ".harness", "runtime", "dispatches")), false);
        assert.equal(readFileSync(streamPath, "utf8"), streamBody);
        assert.equal(readFileSync(rolloutPath, "utf8"), rolloutBody);
        assert.equal(readFileSync(tracePath, "utf8"), traceBody);
      } finally {
        if (!cellClosed) await cell.close();
        removeTempRepository(root);
      }
    },
  );

  const incidentBinding = withPolicyGroup({ actor, source: "local" as const }, "admin");

  async function withIncidentCell(
    name: string,
    run: (cell: Awaited<ReturnType<typeof openRepoCell>>, rootDir: string) => Promise<void>,
  ): Promise<void> {
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${name}-`));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      cloneGoldenGitRepo(rootDir, { variant: "store" });
      cell = await openRepoCell({
        repoId: workspaceId(name),
        rootDir: canonicalRoot(rootDir),
        ownerId: name,
        now: () => "2026-10-24T06:00:00.000Z",
      });
      await run(cell, rootDir);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  }

  function plantNeedsAttentionReceipt(rootDir: string, dispatchId: string): void {
    openDispatchStream(rootDir, {
      dispatchId,
      taskId: "task_incident_owner",
      executionId: "execution_incident_owner",
      runtimeSessionId: `runtime_${dispatchId.slice("dispatch_".length)}`,
      instanceId: "instance-codex",
      startedAt: "2026-10-24T05:56:44.000Z",
      binding: { actor: { principal: { personId: "person-owner" } }, source: "local" },
    });
    appendIncidentActionReceipt(rootDir, dispatchId, {
      pointId: "runtime-incident-worker-stop",
      questionVersion: "runtime-incident-disposition/v1",
      status: "applied",
      selected: "needs_attention",
      action: "needs_attention",
      attention: "question",
      reason: `question: ${dispatchId} needs an owner disposition.`,
      successorDispatchId: null,
      budget: { used: 0, limit: 3, source: "repository" },
      decidedAt: "2026-10-24T05:56:47.000Z",
    });
  }

  test("runtime-incident-dismiss settles a needs_attention receipt as the owner's no_action", async () => {
    await withIncidentCell("incident-dismiss", async (cell, rootDir) => {
      const dispatchId = "dispatch_0123456789abcdef01234567";
      plantNeedsAttentionReceipt(rootDir, dispatchId);
      const dismissed = await cell.run(
        { kind: "runtime-incident-dismiss", dispatchId, reason: "Owner adjudicated: no resume needed." },
        incidentBinding,
      );
      assert.equal(dismissed.outcome, "applied", JSON.stringify(dismissed));
      assert.equal(dismissed.status, "settled_no_write");
      assert.equal("proof" in dismissed, false);
      // The visible disposition becomes the owner's no_action with the reason; the automatic
      // disposition's history stays in the stream records and the annotation audit copy.
      const receipt = readIncidentActionReceipt(rootDir, dispatchId);
      assert.equal(receipt?.status, "applied");
      assert.equal(receipt?.action, "no_action");
      assert.equal(receipt?.selected, "no_action");
      assert.equal(receipt?.reason, "Owner adjudicated: no resume needed.");
      // Idempotent: a second close of the already-settled receipt changes nothing.
      const again = await cell.run(
        { kind: "runtime-incident-dismiss", dispatchId, reason: "Owner adjudicated: no resume needed." },
        incidentBinding,
      );
      assert.equal(again.outcome, "no_changes", JSON.stringify(again));
      assert.equal(again.status, "settled_no_write");
      assert.equal("proof" in again, false);
      assert.equal(readIncidentActionReceipt(rootDir, dispatchId)?.reason, "Owner adjudicated: no resume needed.");
    });
  });

  test("runtime-incident-dismiss fail-closes on receipts it cannot settle", async () => {
    await withIncidentCell("incident-dismiss-reject", async (cell, rootDir) => {
      const streamless = "dispatch_111111111111111111111111",
        claimed = "dispatch_222222222222222222222222",
        resumeSettled = "dispatch_333333333333333333333333";
      plantNeedsAttentionReceipt(rootDir, claimed);
      appendIncidentActionReceipt(rootDir, claimed, {
        pointId: "runtime-incident-worker-stop",
        questionVersion: "runtime-incident-disposition/v1",
        status: "claimed",
        decidedAt: "2026-10-24T06:05:00.000Z",
      });
      plantNeedsAttentionReceipt(rootDir, resumeSettled);
      appendIncidentActionReceipt(rootDir, resumeSettled, {
        pointId: "runtime-incident-worker-stop",
        questionVersion: "runtime-incident-disposition/v1",
        status: "applied",
        selected: "resume_original",
        action: "resume",
        attention: null,
        reason: null,
        successorDispatchId: "dispatch_444444444444444444444444",
        budget: { used: 1, limit: 3, source: "repository" },
        decidedAt: "2026-10-24T06:05:00.000Z",
      });
      // cell.run settles coded failures as op_rejected receipts, so each guard asserts the receipt's
      // code rather than a thrown error.
      const streamlessRun = await cell.run(
        { kind: "runtime-incident-dismiss", dispatchId: streamless, reason: "No receipt here." },
        incidentBinding,
      );
      assert.equal(streamlessRun.outcome, "op_rejected", JSON.stringify(streamlessRun));
      assert.equal(streamlessRun.code, "entity_not_found");
      const claimedRun = await cell.run(
        { kind: "runtime-incident-dismiss", dispatchId: claimed, reason: "Claim still in flight." },
        incidentBinding,
      );
      assert.equal(claimedRun.outcome, "op_rejected", JSON.stringify(claimedRun));
      assert.equal(claimedRun.code, "content_not_ready");
      // A receipt whose automatic disposition already launched a successor is not awaiting a ruling;
      // closing it again is a no-op, not an overwrite of the settled resume.
      const settled = await cell.run(
        { kind: "runtime-incident-dismiss", dispatchId: resumeSettled, reason: "Already resumed." },
        incidentBinding,
      );
      assert.equal(settled.outcome, "no_changes", JSON.stringify(settled));
      assert.equal(readIncidentActionReceipt(rootDir, resumeSettled)?.action, "resume");
    });
  });

  const spendCapDefinition: AgentDefinitionSnapshot = {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId: "codex-spend-cap",
    installationId: "installation-codex-spend-cap",
    kindId: "codex",
    providerId: "openai",
    model: "gpt-5.6-sol",
    reasoningEffort: "high",
    endpointKind: "custom",
    baseUrlHash: "sha256:289d412cd8961bf0",
    authMode: "api-key",
  };
  const spendCapInstallation: RuntimeInstallationWitness = {
    installationId: spendCapDefinition.installationId,
    kindId: spendCapDefinition.kindId,
    executablePath: "/opt/witnessed/codex-spend-cap",
    version: "1.0.0",
    observedAt: "2026-10-24T00:00:00.000Z",
  };

  test("a dispatch over its declared token limit is terminated and settled with the cap reason", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-spend-cap-"));
    const eventuallyValue = <T>(read: () => T | null | Promise<T | null>): Promise<T> => waitForDurableValue(read);
    try {
      cloneGoldenGitRepo(root, { variant: "store" });
      mkdirSync(path.join(root, "harness"), { recursive: true });
      writeFileSync(path.join(root, "harness", "harness.yaml"), "settings:\n  runtime:\n    dispatchUsageLimit: 100\n");
      grantTestPolicyGroups(["person-spend-cap"], "admin");
      let output: ((chunk: string) => void) | null = null,
        terminateCalls = 0;
      const cell = await openRepoCell({
        repoId: workspaceId("runtime-spend-cap"),
        rootDir: canonicalRoot(root),
        ownerId: "spend-cap-test",
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: spendCapDefinition.instanceId,
            name: "Codex Spend Cap",
            kindId: spendCapDefinition.kindId,
            installationId: spendCapDefinition.installationId,
            providerId: spendCapDefinition.providerId,
            models: [spendCapDefinition.model],
            defaultModel: spendCapDefinition.model,
            enabled: true,
            permissionMode: "bypass",
            codex: {
              reasoningEffort: spendCapDefinition.reasoningEffort,
              baseUrl: spendCapDefinition.baseUrl,
              baseUrlConfigured: true,
              wire_api: null,
              requires_openai_auth: null,
              http_headers: null,
            },
            authMode: spendCapDefinition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: (_instanceId, request) => ({
          definition: spendCapDefinition,
          installation: spendCapInstallation,
          executablePath: spendCapInstallation.executablePath,
          args: ["exec", "--json", "-"],
          env: { HOME: "/isolated/codex-spend-cap/home", OPENAI_API_KEY: "resolved-only-in-daemon" },
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (_input, persistence) => {
          appendRuntimeWorkerRecord(root, persistence.dispatchId, {
            kind: "process_started",
            occurredAt: "2026-10-24T00:00:01.000Z",
            pid: 4321,
          });
          return {
            pid: 4321,
            onOutput: (listener) => {
              output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: () => undefined,
            terminate: () => {
              terminateCalls += 1;
            },
          };
        },
      });
      try {
        const binding = withPolicyGroup(
            {
              actor: { principal: { personId: "person-spend-cap" }, executor: null },
              source: "local" as const,
            },
            "admin",
          ),
          receipt = await cell.spawnRuntime(
            {
              runtimeInstanceId: spendCapDefinition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Consume past the declared limit.",
              taskId: null,
              dispatchKey: "spend-cap-over-limit",
            },
            binding,
          );
        assert.equal(receipt.outcome, "applied");
        assert.equal(
          readDispatchStreamHeaders(root).find((header) => header.dispatchId === receipt.dispatchId)?.tokenLimit,
          100,
        );
        output?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 80, output_tokens: 30 } }) + "\n");
        const settled = await eventuallyValue(async () => {
            const read = await cell.read("repo.agentRuntime.sessions.read", {
              runtimeSessionId: String(receipt.runtimeSessionId),
            });
            return read.session.activity.outcome === "failed" ? read : null;
          }),
          row = await cell.read("repo.agentRuntime.sessions.read", {
            runtimeSessionId: String(receipt.runtimeSessionId),
          });
        assert.equal(terminateCalls, 1);
        assert.equal(settled.session.activity.reasonCode, "runtime_spend_cap_exceeded");
        assert.equal(settled.settlement?.outcome, "failed");
        assert.match(settled.settlement?.reason ?? "", /110 tokens consumed \(limit 100\)/u);
        assert.equal(row.session.activity.outcome, "failed");
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  });
});
