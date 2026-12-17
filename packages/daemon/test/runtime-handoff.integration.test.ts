// harness-test-tier: integration
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import { consumeKnownError, sha256Text } from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createRealizedTaskPlanFixture, realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instance-store.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import {
  localUserDaemonEndpoint,
  perUserSocketRoot,
  resolveLocalDaemonEndpoint,
} from "../src/daemon-host/client/local-daemon-target.ts";
import { JsonRpcLineClient } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { openDaemonRuntimePorts } from "../src/daemon-host/daemon-runtime-ports.ts";
import { daemonProcessAlive } from "../src/daemon-host/daemon-singleton.ts";
import { appendRuntimeWorkerRecord, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { runFleetRuntimeEventClient, runFleetTaskCommandClient } from "../src/daemon-host/fleet/peer.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import {
  createRuntimeCallbackRelay,
  removeRuntimeCallbackRelay,
  runtimeCallbackRelaySpec,
  validateRuntimeCallbackRelayPath,
} from "../src/daemon-host/runtime-callback-relay.ts";
import {
  runtimeExecutionActor,
  type RuntimeExecutionPrincipal,
} from "../src/daemon-host/runtime-execution-credential.ts";
import { requireExecutionRequestScope } from "../src/daemon-host/runtime-execution-scope.ts";
import { resolveRuntimeInstanceCandidates } from "../src/daemon-host/runtime-spawn-mission.ts";
import { adoptNativeProcess, launchNative } from "../src/daemon-host/runtime-spawn-process.ts";
import { serveJsonRpcStream } from "../src/daemon-host/transport/json-rpc-stream.ts";
import { cloneGoldenGitRepo } from "./fixtures/runtime-git.ts";
import {
  definition as definitionImported1,
  git,
  initIngressRepo,
  installation,
  rpc,
} from "./fixtures/runtime-ingress.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { fleetFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { signInProcessPolicyTestUser } from "./keycloak-process-policy.fixtures.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
} from "./repo-settings.fixture.ts";
import { definition, initHarnessRepo, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";

const nativeId = "019abcdef-1234-5678-9999-abcdef123456";
const body = Buffer.from(
  JSON.stringify({
    type: "session_meta",
    payload: {
      id: nativeId,
      cli_version: "0.159.1",
      timestamp: "2026-10-01T00:00:00.000Z",
    },
  }) +
    "\n" +
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "private-native-sentinel".repeat(8000) }],
      },
    }) +
    "\n",
);

test(
  "private export, lease-bound target read, atomic resume consumption and revocation through Fleet",
  { timeout: 90_000 },
  async (t) => {
    const f = await fleetFixture(t),
      source = f.subject,
      target = { ...source, nodeId: "node-two", viewId: "node-two" },
      center = await f.hold(
        listenFleetTls({
          host: f.host,
          ...f.writerOptions,
          stateRoot: f.stateRoot,
          key: f.key,
          cert: f.cert,
          replicaDiskQuotaBytes: 64 * 1024 * 1024,
          authenticate: (_node, credential) => credential === "machine-secret",
          nodeOwner: f.owners.nodeOwner,
          verifyHuman: f.owners.verifyHuman,
        }),
      ),
      peer = (nodeId = source.nodeId) => ({
        readAccessToken: async () => `device-token-${nodeId}`,
        port: center.port,
        ca: f.cert,
        nodeId,
        credential: "machine-secret",
        repoId: source.repoId,
      }),
      context = { taskId: source.taskId, executionId: source.executionId, role: null },
      dispatch = (key: string, extra: Record<string, unknown> = {}) => {
        const hash = createHash("sha256").update(`${source.repoId}\0${key}`).digest("hex");
        return {
          opId: `runtime-spawn-${hash.slice(0, 32)}`,
          eventType: "runtime_dispatch_requested",
          dispatchContext: context,
          payload: {
            dispatchId: `dispatch_${hash.slice(0, 24)}`,
            runtimeSessionId: `runtime_${hash.slice(24, 48)}`,
            instanceId: definition.instanceId,
            installationId: definition.installationId,
            kindId: "codex",
            dispatchKey: key,
            definitionSnapshotRef: "artifact:runtime-definition/handoff-test",
            definitionSnapshot: { ...definition, kindId: "codex" },
            taskId: source.taskId,
            executionId: context.executionId,
            agentId: "agent-source",
            handoffEnabled: true,
            ...extra,
          },
        };
      },
      first = dispatch("handoff-source"),
      dispatchId = first.payload.dispatchId,
      command = (nodeId: string, action: Record<string, unknown>, privatePayload?: Uint8Array) =>
        runFleetTaskCommandClient({
          ...peer(nodeId),
          taskId: source.taskId,
          opId: `command-${randomUUID()}`,
          waitMs: 0,
          action: action as { kind: string },
          ...(privatePayload ? { privatePayload } : {}),
        });
    await runFleetRuntimeEventClient({ ...peer(), ...first });
    const sessionId = first.payload.runtimeSessionId;
    for (const [eventType, payload] of [
      [
        "runtime_session_started",
        {
          runtimeSessionId: sessionId,
          instanceId: definition.instanceId,
          installationId: definition.installationId,
          kindId: "codex",
          definitionSnapshotRef: first.payload.definitionSnapshotRef,
          launchGeneration: 1,
          attachable: true,
          taskBinding: { taskId: source.taskId, executionId: source.executionId },
        },
      ],
      [
        "runtime_session_provider_bound",
        { runtimeSessionId: sessionId, providerSessionId: nativeId, transcriptRef: "provider:native" },
      ],
    ] as const)
      await runFleetRuntimeEventClient({ ...peer(), eventType, payload, opId: eventType });
    const exportAction = { kind: "runtime-handoff-export", operation: "export", dispatchId, commit: "a".repeat(40) };
    // dec_DBF9CCB96B1A7D35A3214615E1 CH2/CH6 grants three distinct scopes, never ownership alone.
    const handoffScopes = ["runtime-handoff-export", "runtime-handoff-claim", "runtime-handoff-revoke"];
    f.owners.keycloak.revoke("person-owner", source.repoId, handoffScopes);
    for (const kind of handoffScopes) {
      const denied = await command(
        source.nodeId,
        kind === exportAction.kind
          ? exportAction
          : { kind, operation: kind.replace("runtime-handoff-", ""), dispatchId },
        kind === exportAction.kind ? body : undefined,
      );
      assert.equal(denied.receipt?.code, "authorization_denied", JSON.stringify(denied));
      assert.equal(denied.receipt?.authorizationDecision?.outcome, "denied");
    }
    assert.equal(existsSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId)), false);
    f.owners.keycloak.permit("person-owner", source.repoId, handoffScopes);
    const active = await command(source.nodeId, exportAction, body);
    assert.equal(active.receipt?.code, "runtime_handoff_ineligible", JSON.stringify(active));
    await runFleetRuntimeEventClient({
      ...peer(),
      eventType: "runtime_session_exited",
      payload: { runtimeSessionId: sessionId },
      opId: "source-exited",
    });
    await runFleetRuntimeEventClient({
      ...peer(),
      eventType: "runtime_session_outcome_observed",
      opId: "source-outcome",
      resultBody: "settled",
      payload: {
        runtimeSessionId: sessionId,
        outcome: "succeeded",
        exitCode: 0,
        resultRef: `artifact:runtime-result/sha256/${sha256Text("settled")}`,
        result: { sha256: sha256Text("settled"), size: 7, mediaType: "text/plain; charset=utf-8" },
      },
    });
    const settledTask = JSON.parse(
      String((await f.host.run(source.repoId, { kind: "task-show", taskId: source.taskId }, f.auth)).evidence),
    );
    assert.equal(settledTask.lease, null, "the accepted runtime outcome releases its task lease atomically");
    const exported = await command(source.nodeId, exportAction, body);
    assert.equal(exported.outcome, "applied", JSON.stringify(exported));
    assert.ok(exported.receipt?.checkpoint, JSON.stringify(exported));
    const checkpointFile = path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "checkpoint.json");
    assert.equal(existsSync(checkpointFile), true);
    assert.equal(readFileSync(checkpointFile, "utf8").includes("private-native-sentinel"), false);
    const viewRoot = path.join(f.root, "private-checkpoint-replica");
    await catchUpReplica({
      ...peer(target.nodeId),
      viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
    });
    const view = locateFleetMirrorView(viewRoot, source.repoId);
    assert.ok(view);
    assert.equal(
      [...view.entries.keys()].some((name) => /rollout|runtime-handoffs/u.test(name)),
      false,
    );
    const claim = { kind: "runtime-handoff-claim", operation: "claim", dispatchId };
    const noLease = await command(target.nodeId, claim);
    assert.equal(noLease.receipt?.code, "runtime_task_lease_required", JSON.stringify(noLease));
    const returned = await f.host.run(
      source.repoId,
      { kind: "task-transition", taskId: source.taskId, status: "planned", reason: "Explicit rework before handoff" },
      f.auth,
    );
    assert.equal(returned.outcome, "applied", JSON.stringify(returned));
    const started = await f.host.run(
      source.repoId,
      { kind: "task-start", taskId: source.taskId },
      f.owners.auth(target),
    );
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    assert.equal(typeof started.executionId, "string");
    context.executionId = String(started.executionId);
    assert.notEqual(context.executionId, source.executionId);
    const ready = await command(target.nodeId, claim);
    assert.equal(ready.outcome, "applied", JSON.stringify(ready));
    assert.equal(ready.receipt?.outcome, "no_changes");
    const chunks: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const chunk = await command(target.nodeId, { ...claim, offset });
      const bytes = Buffer.from(String(chunk.receipt?.dataBase64), "base64");
      assert.ok(bytes.length > 0);
      offset += bytes.length;
      assert.equal(chunk.receipt?.nextOffset, offset);
      chunks.push(bytes);
      if (chunk.receipt?.done) break;
    }
    assert.ok(chunks.length > 1);
    assert.deepEqual(Buffer.concat(chunks), body);
    const sameNode = await command(source.nodeId, claim);
    assert.equal(sameNode.receipt?.code, "runtime_handoff_target_same");
    const otherNode = await command("node-slow", claim);
    assert.equal(otherNode.receipt?.code, "runtime_task_lease_required");
    await f.owners.reassign(target.nodeId, "person-other");
    const otherOwner = await command(target.nodeId, claim);
    assert.equal(otherOwner.receipt?.code, "runtime_handoff_owner_mismatch", JSON.stringify(otherOwner));
    await f.owners.reassign(target.nodeId, "person-owner");
    await assert.rejects(
      runFleetRuntimeEventClient({
        ...peer(),
        ...dispatch("source-resume", {
          resumedFromDispatchId: dispatchId,
          resumeProviderSessionId: nativeId,
        }),
      }),
      { code: "runtime_task_lease_required" },
    );
    await assert.rejects(
      runFleetRuntimeEventClient({
        ...peer(target.nodeId),
        ...dispatch("raw-resume", {
          resumeProviderSessionId: nativeId,
        }),
      }),
      { code: "runtime_handoff_source_exported" },
    );
    await assert.rejects(
      runFleetRuntimeEventClient({
        ...peer(),
        eventType: "runtime_handoff_revoked",
        opId: "forged-revoke",
        payload: { dispatchId, runtimeSessionId: sessionId },
      }),
      /violates closed schema/u,
    );
    const resumed = {
      resumedFromDispatchId: dispatchId,
      handoffCheckpointId: dispatchId,
      resumeProviderSessionId: nativeId,
      acceptedCommit: "a".repeat(40),
    };
    await assert.rejects(
      runFleetRuntimeEventClient({
        ...peer(target.nodeId),
        ...dispatch("wrong-sha", { ...resumed, acceptedCommit: "b".repeat(40) }),
      }),
      { code: "runtime_handoff_binding_mismatch" },
    );
    const attempts = await Promise.allSettled(
      ["target-one", "target-two"].map((key) =>
        runFleetRuntimeEventClient({ ...peer(target.nodeId), ...dispatch(key, resumed) }),
      ),
    );
    assert.equal(attempts.filter((item) => item.status === "fulfilled").length, 1, JSON.stringify(attempts));
    assert.equal(
      (attempts.find((item) => item.status === "rejected") as PromiseRejectedResult).reason.code,
      "runtime_dispatch_already_resumed",
    );
    const acceptedKey = ["target-one", "target-two"][attempts.findIndex((item) => item.status === "fulfilled")];
    const acceptedReplay = await command(target.nodeId, { ...claim, dispatchKey: acceptedKey });
    assert.equal(acceptedReplay.receipt?.replayed, true, JSON.stringify(acceptedReplay));
    assert.equal(acceptedReplay.receipt?.handoffResumed, false, "admission alone does not confirm provider resume");
    const repeated = await command(target.nodeId, claim);
    assert.equal(repeated.receipt?.code, "runtime_dispatch_already_resumed", JSON.stringify(repeated));
    await center.close();
    await f.host.close();
    const restarted = await openDaemonHost({ daemonId: "fleet-center", userRoot: path.join(f.root, "user") });
    f.track(() => restarted.close());
    await restarted.attachmentsSettled();
    const afterRestart = await restarted.run(source.repoId, claim, f.owners.auth(target));
    assert.equal(afterRestart.code, "runtime_dispatch_already_resumed", JSON.stringify(afterRestart));
    const revoked = await restarted.run(source.repoId, { kind: "runtime-handoff-revoke", dispatchId }, f.auth);
    assert.equal(revoked.outcome, "applied", JSON.stringify(revoked));
    assert.equal(existsSync(path.join(path.dirname(checkpointFile), "rollout.jsonl")), false);
    const revokedRead = await restarted.run(source.repoId, claim, f.owners.auth(target));
    assert.equal(revokedRead.code, "runtime_handoff_revoked");
    const events = makeTaskEventReader({ rootDir: f.repo, repoId: source.repoId }).read().events;
    assert.equal(JSON.stringify(events).includes("private-native-sentinel"), false);
  },
);

// Consolidated verbatim from packages/daemon/test/runtime-spawn-handoff.integration.test.ts
describe("runtime-spawn-handoff", () => {
  const definition = definitionImported1;
  test("a settled dispatch re-enters its unsubmitted execution as a same-principal handoff", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-spawn-handoff-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      executablePath = writeProviderExecutable(path.join(parent, "codex-stub.mjs"), "process.exit(0);\n"),
      repoId = "runtime-spawn-handoff",
      uid = process.getuid?.() ?? 0;
    initIngressRepo(root, uid);
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    registerDaemonRepo({
      canonicalRoot: root,
      repoId,
      userRoot,
      createConvenienceLinks: false,
    });
    const auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: {
          ownerUid: uid,
          source: "unix-socket-filesystem-owner-boundary",
        },
      } as const,
      ingressDefinition = { ...definition, authMode: "subscription" as const },
      ingressInstallation = { ...installation, executablePath };
    let launchCount = 0;
    const exitListeners: ((code: number | null) => void)[] = [];
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    const host = await openDaemonHost({
      daemonId: "runtime-spawn-handoff",
      userRoot,
      runtimeDiscover: () => [ingressInstallation],
      runtimeLaunch: (_prepared, persistence) => {
        launchCount += 1;
        const pid = syntheticStoppedPid(launchCount);
        recordStoppedFixtureContainment(persistence, pid);
        return {
          pid,
          onOutput: (listener) => {
            queueMicrotask(() =>
              listener(`${JSON.stringify({ type: "thread.started", thread_id: "provider-task-session" })}\n`),
            );
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            exitListeners.push(listener);
          },
          terminate: () => undefined,
        };
      },
    });
    await host.attachmentsSettled();
    const createReadyTask = async (taskId: string, title: string): Promise<void> => {
      await createRealizedTaskPlanFixture(
        root,
        async () => {
          const created = await host.run(repoId, { kind: "task-create", taskId, title }, auth);
          const publication = await host.run(
            repoId,
            {
              kind: "receipt-show",
              opId: created.opId,
              waitFor: ["git_verified", "worktree_visible"],
              timeoutMs: 5000,
            },
            auth,
          );
          assert.equal(publication.wait?.state, "satisfied", JSON.stringify(publication));
          return created;
        },
        (planPath) => host.run(repoId, { kind: "doc-submit", paths: [planPath] }, auth),
        title,
      );
    };
    try {
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: ingressDefinition.instanceId,
          name: "Codex Review",
          kindId: ingressDefinition.kindId,
          installationId: ingressDefinition.installationId,
          providerId: ingressDefinition.providerId,
          models: [ingressDefinition.model],
          permissionMode: "workspace-write",
          isolationState: "enforced",
          codex: { reasoningEffort: ingressDefinition.reasoningEffort, fast: ingressDefinition.fast },
          authMode: ingressDefinition.authMode,
        },
        auth,
      );
      const taskId = "task-runtime-handoff-rejoin";
      await createReadyTask(taskId, "Runtime handoff rejoin");
      const exitsBeforeFirst = exitListeners.length,
        first = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: ingressDefinition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Claim the execution, then settle.",
            taskId,
            dispatchKey: "handoff-rejoin-first",
          },
        });
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      const firstBinding = await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === first.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      assert.equal(firstBinding?.type, "runtime_session_task_bound");
      if (firstBinding?.type !== "runtime_session_task_bound") throw new Error("missing first task binding");
      const executionId = firstBinding.payload.executionId,
        settledAt = "2026-09-14T00:00:00.000Z";
      // Drive the first dispatch to a durable settlement: provider frames, then process exit.
      for (const event of [
        { type: "thread.started", thread_id: "provider-handoff-rejoin" },
        { type: "item.completed", item: { id: "message-1", type: "agent_message", text: "first attempt done" } },
        { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
      ])
        appendRuntimeWorkerRecord(root, String(first.dispatchId), {
          kind: "provider_event",
          occurredAt: settledAt,
          event,
        });
      appendRuntimeWorkerRecord(root, String(first.dispatchId), {
        kind: "process_exit",
        occurredAt: settledAt,
        exitCode: 0,
        signal: null,
      });
      exitListeners[exitsBeforeFirst]!(0);
      const settledEvents = await waitForArrival(async () => {
        const events = makeTaskEventReader({ repoId, rootDir: root }).read().events;
        return events.some(
          (event) =>
            event.type === "runtime_session_outcome_observed" &&
            event.payload.runtimeSessionId === first.runtimeSessionId,
        ) &&
          events.some(
            (event) =>
              event.type === "lease_released" &&
              event.taskId === taskId &&
              event.payload.execution.executionId === executionId,
          )
          ? events
          : null;
      }, watchDirectoryArrival(parent));
      const settledRevision = Math.max(
        ...settledEvents
          .filter(
            (event) =>
              (event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === first.runtimeSessionId) ||
              (event.type === "lease_released" &&
                event.taskId === taskId &&
                event.payload.execution.executionId === executionId),
          )
          .map((event) => event.workspaceRevision),
      );
      const settledState = makeTaskProjection({
        rootDir: root,
        projectionPath: path.join(parent, "settled-state.sqlite"),
        eventStore: makeTaskEventReader({ repoId, rootDir: root }),
      });
      try {
        settledState.catchUp();
        const read = settledState.read(taskId);
        assert.ok(read.watermark >= settledRevision);
        const snapshot = read.snapshot;
        assert.equal(snapshot.lease, null, "a settled dispatch must release the execution lease");
        assert.deepEqual(
          snapshot.executions.map((execution) => ({ state: execution.state, submittedAt: execution.submittedAt })),
          [{ state: "active", submittedAt: null }],
          "the settled round keeps exactly one active, unsubmitted execution",
        );
      } finally {
        settledState.close();
      }
      // Negative control: in that state a different agent identity — a RuntimeSession holding an
      // unrelated task's execution — must not take over the unsubmitted execution.
      const outsiderTaskId = "task-runtime-handoff-outsider";
      await createReadyTask(outsiderTaskId, "Runtime handoff outsider");
      const outsider = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Hold an unrelated execution.",
          taskId: outsiderTaskId,
          dispatchKey: "handoff-rejoin-outsider",
        },
      });
      assert.equal(outsider.outcome, "applied", JSON.stringify(outsider));
      await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === outsider.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      const launchesBeforeOutsiderClaim = launchCount,
        outsiderClaim = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: ingressDefinition.instanceId,
            cwd: { scope: "repo-root" },
            taskId,
            dispatchKey: "handoff-rejoin-outsider-claim",
            executor: { kind: "agent", id: `runtime-session:${String(outsider.runtimeSessionId)}` },
          },
        });
      t.diagnostic(`outsider claim receipt=${JSON.stringify(outsiderClaim)}`);
      assert.equal(outsiderClaim.outcome, "op_rejected", JSON.stringify(outsiderClaim));
      assert.equal(outsiderClaim.code, "executor_binding_invalid", JSON.stringify(outsiderClaim));
      assert.equal(launchCount, launchesBeforeOutsiderClaim, "the rejected dispatch must not launch a provider");
      // The contract: the same principal redispatches and re-enters the same execution.
      const second = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Rejoin the execution as a new RuntimeSession.",
          taskId,
          dispatchKey: "handoff-rejoin-second",
        },
      });
      assert.equal(second.outcome, "applied", JSON.stringify(second));
      const secondBinding = await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === second.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      assert.equal(secondBinding?.type, "runtime_session_task_bound");
      if (secondBinding?.type !== "runtime_session_task_bound") throw new Error("missing second task binding");
      assert.equal(
        secondBinding.payload.executionId,
        executionId,
        "the handoff must re-enter the settled round's execution",
      );
      const events = makeTaskEventReader({ repoId, rootDir: root }).read().events,
        rejoin = events.find(
          (event) =>
            event.type === "execution_started" &&
            event.taskId === taskId &&
            event.payload.reason === "same_principal_reconnect",
        );
      assert.ok(rejoin, "the handoff must record execution_started with reason same_principal_reconnect");
      assert.equal(rejoin?.type, "execution_started");
      if (rejoin?.type === "execution_started") {
        assert.equal(rejoin.payload.execution.executionId, executionId);
        assert.deepEqual(rejoin.actor.executor, {
          kind: "agent",
          id: `runtime-session:${String(second.runtimeSessionId)}`,
        });
      }
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/runtime-callback-relay.integration.test.ts
describe("runtime-callback-relay", () => {
  /** Real relay sockets share one per-user namespace across concurrently running test files,
   * so every live-socket test mints its own dispatch id instead of reusing a fixed one. */
  const uniqueDispatchId = (): string => `dispatch_${randomBytes(12).toString("hex")}`;

  test(
    "callback relay attributes a credential-omitting runtime write to its execution",
    { skip: process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || process.platform === "win32", timeout: 60_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-callback-relay-identity-")),
        userRoot = path.join(parent, "daemon-user"),
        dispatchId = uniqueDispatchId(),
        daemonId = "callback-relay-identity",
        executionCredential = "execution-credential-from-spawn",
        repoId = "repo-callback-relay-identity",
        runtimeSessionId = "runtime_callback_relay_identity",
        taskId = "task-callback-relay-identity",
        principal: RuntimeExecutionPrincipal = {
          personId: "owner",
          repoId,
          runtimeSessionId,
          dispatchId,
          taskId,
          executionId: "exec-callback-relay-identity",
          role: "implementation",
          source: "local",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      mkdirSync(userRoot, { recursive: true });
      mkdirSync(path.join(parent, "repo", ".harness", "runtime", "dispatches"), { recursive: true });
      writeFileSync(path.join(parent, "repo", ".harness", "runtime", "dispatches", `${dispatchId}.jsonl`), "");
      const root = path.join(parent, "repo"),
        expectedEndpoint = localUserDaemonEndpoint(userRoot, daemonId),
        route = { userRoot, daemonId, endpoint: `\0${path.basename(expectedEndpoint)}` },
        spec = runtimeCallbackRelaySpec(dispatchId, route),
        hello = {
          jsonrpc: "2.0",
          id: 1,
          method: "protocol.hello",
          params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
        },
        write = {
          jsonrpc: "2.0",
          id: 2,
          method: "repo.task.run",
          params: {
            repo: { repoId },
            payload: { action: { kind: "task-progress-append", taskId, text: "relay write" } },
          },
        },
        executablePath = writeProviderExecutable(
          path.join(parent, "provider.mjs"),
          `import net from "node:net"; let buffered = ""; let sentWrite = false; const socket = net.createConnection(process.env.HARNESS_DAEMON_ENDPOINT); socket.on("connect", () => socket.write(${JSON.stringify(`${JSON.stringify(hello)}\n`)})); socket.on("data", (chunk) => { buffered += chunk.toString("utf8"); const lines = buffered.split("\\n"); buffered = lines.pop() ?? ""; for (const line of lines) { const frame = JSON.parse(line); if (frame.id === 1 && !sentWrite) { sentWrite = true; socket.write(${JSON.stringify(`${JSON.stringify(write)}\n`)}); } else if (frame.id === 2) { socket.destroy(); process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "callback-relay-identity" }) + "\\n"); process.exit(0); } } });`,
        );
      let recordedActor: unknown;
      const actorWaiters = new Set<() => void>();
      const privateServer = net.createServer((socket) => {
        serveJsonRpcStream({
          input: socket,
          output: socket,
          transportKind: "unix-socket",
          authContext: { transportKind: "unix-socket" },
          createProtocolServer: (authContext, emit, connectionId, signal) =>
            createJsonRpcProtocolServer({
              host: {
                run: async (_repo: string, _action: unknown, auth: typeof authContext) => {
                  recordedActor = auth.executionPrincipal
                    ? runtimeExecutionActor(auth.executionPrincipal)
                    : { principal: { personId: auth.oidcPrincipal?.personId }, executor: null };
                  for (const wake of actorWaiters) wake();
                  return { outcome: "applied" };
                },
              } as never,
              build: daemonBuildStamp(),
              authContext: { ...authContext, connectionSignal: signal },
              executionPrincipal: async (credential) => {
                assert.equal(credential, executionCredential);
                return principal;
              },
              sessionPrincipal: async () => ({
                personId: "owner",
                subject: "owner-subject",
                accessToken: "session-token",
                expiresAt: Date.now() + 60_000,
                authority: { url: "https://authority.invalid", realm: "test", clientId: "harness-center" },
              }),
              emit,
              connectionId,
            }),
        });
      });
      await listen(privateServer, route.endpoint);
      let runtime: ReturnType<typeof launchNative> | null = null;
      try {
        runtime = launchNative(
          {
            executablePath,
            args: [],
            env: {
              HARNESS_DAEMON_USER_ROOT: userRoot,
              HARNESS_DAEMON_ID: daemonId,
              HARNESS_DAEMON_ENDPOINT: spec.path,
              HARNESS_EXECUTION_CREDENTIAL: executionCredential,
            },
            cwd: root,
            prompt: "",
            installation: { kindId: "codex" },
            protocolFamily: "codex",
            permissionMode: "workspace-write",
          } as never,
          { rootDir: root, dispatchId, callbackRelay: spec },
        );
        await waitForArrival(
          () => (recordedActor !== undefined ? true : null),
          (arrive) => {
            actorWaiters.add(arrive);
            return () => actorWaiters.delete(arrive);
          },
        );
        assert.deepEqual(recordedActor, {
          principal: { personId: "owner" },
          executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
        });
        await runtime.terminateTree?.();
        recordedActor = undefined;
        await withJsonRpcClient(route.endpoint, async (client) => {
          await client.request("repo.task.run", write.params);
        });
        assert.deepEqual(recordedActor, { principal: { personId: "owner" }, executor: null });
      } finally {
        await runtime?.terminateTree?.();
        await closeServer(privateServer);
        removeTempRepository(parent);
      }
    },
  );

  test(
    "bypass runtime reaches the daemon through the relay while its execution scope still refuses another task",
    { skip: process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || process.platform === "win32" },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-callback-relay-bypass-")),
        userRoot = path.join(parent, "daemon-user"),
        dispatchId = uniqueDispatchId(),
        daemonId = "callback-relay-bypass",
        executionCredential = "bypass-execution-credential",
        repoId = "repo-callback-relay-bypass",
        taskId = "task-callback-relay-bypass",
        foreignTaskId = "task-callback-relay-foreign",
        principal: RuntimeExecutionPrincipal = {
          personId: "owner",
          repoId,
          runtimeSessionId: "runtime_callback_relay_bypass",
          dispatchId,
          taskId,
          executionId: "exec-callback-relay-bypass",
          role: "implementation",
          source: "local",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      mkdirSync(userRoot, { recursive: true });
      mkdirSync(perUserSocketRoot(), { recursive: true, mode: 0o700 });
      const expectedEndpoint = localUserDaemonEndpoint(userRoot, daemonId),
        route = { userRoot, daemonId, endpoint: expectedEndpoint },
        privateServer = net.createServer((socket) => {
          serveJsonRpcStream({
            input: socket,
            output: socket,
            transportKind: "unix-socket",
            authContext: { transportKind: "unix-socket" },
            createProtocolServer: (authContext, emit, connectionId, signal) =>
              createJsonRpcProtocolServer({
                host: {
                  run: async () => ({ outcome: "applied" }),
                } as never,
                build: daemonBuildStamp(),
                authContext: { ...authContext, connectionSignal: signal },
                executionPrincipal: async (credential, method, params) => {
                  assert.equal(credential, executionCredential);
                  requireExecutionRequestScope(principal, method, params);
                  return principal;
                },
                emit,
                connectionId,
              }),
          });
        });
      await listen(privateServer, route.endpoint);
      const spec = runtimeCallbackRelaySpec(dispatchId, route),
        relay = createRuntimeCallbackRelay({
          dispatchId,
          route,
          relayPath: spec.path,
          executionCredential,
        });
      try {
        await relay.start();
        await withJsonRpcClient(relay.endpoint, async (client) => {
          const read = await client.request("repo.task.read", {
            repo: { repoId },
            payload: { action: { kind: "task-show", taskId } },
          });
          assert.equal(read.outcome, "applied", JSON.stringify(read));
          const write = await client.request("repo.task.run", {
            repo: { repoId },
            payload: { action: { kind: "task-progress-append", taskId, text: "bypass relay write" } },
          });
          assert.equal(write.outcome, "applied", JSON.stringify(write));
          const foreign = await client.request("repo.task.run", {
            repo: { repoId },
            payload: { action: { kind: "task-progress-append", taskId: foreignTaskId, text: "foreign write" } },
          });
          assert.equal(foreign.outcome, "op_rejected", JSON.stringify(foreign));
          assert.equal(foreign.code, "execution_credential_rejected");
        });
      } finally {
        await relay.stop();
        await closeServer(privateServer);
        removeTempRepository(parent);
      }
    },
  );

  test(
    "callback relay forwards the sealed route and cleans up after settlement",
    { skip: process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || process.platform === "win32" },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-callback-relay-")),
        root = path.join(parent, "repo"),
        userRoot = path.join(root, "daemon-user"),
        daemonId = "callback-relay",
        dispatchId = uniqueDispatchId();
      mkdirSync(userRoot, { recursive: true });
      const expectedEndpoint = localUserDaemonEndpoint(userRoot, daemonId),
        privateEndpoint = `\0${path.basename(expectedEndpoint)}`,
        route = { userRoot, daemonId, endpoint: privateEndpoint };
      const privateServer = net.createServer((socket) => {
        socket.on("data", (chunk) => socket.write(`ack:${chunk.toString("utf8")}`));
      });
      await listen(privateServer, privateEndpoint);
      const spec = runtimeCallbackRelaySpec(dispatchId, route);
      const relay = createRuntimeCallbackRelay({ dispatchId, route, relayPath: spec.path });
      try {
        await relay.start();
        assert.notEqual(relay.endpoint, route.endpoint);
        assert.equal(path.dirname(relay.endpoint), perUserSocketRoot());
        assert.equal(await echo(relay.endpoint, "policy-authorized-callback"), "ack:policy-authorized-callback");
        await relay.stop();
        assert.equal(existsSync(spec.path), false);
        assert.equal(existsSync(path.dirname(spec.path)), true);
      } finally {
        await relay.stop();
        await closeServer(privateServer);
        removeTempRepository(parent);
      }
    },
  );

  test(
    "callback relay starts and forwards on a repository root longer than the socket address limit",
    { skip: process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || process.platform === "win32" },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-callback-relay-long-")),
        // One >104-byte socket path is the incident shape: the workspace contributes so many
        // bytes that any socket under it would exceed the macOS sun_path limit.
        padded = "p".repeat(140),
        root = path.join(parent, padded, "repo"),
        userRoot = path.join(parent, "daemon-user"),
        dispatchId = uniqueDispatchId(),
        daemonId = "callback-relay-long";
      mkdirSync(root, { recursive: true });
      mkdirSync(userRoot, { recursive: true });
      const route = { userRoot, daemonId, endpoint: `\0${path.basename(localUserDaemonEndpoint(userRoot, daemonId))}` },
        workspaceSocketBytes = Buffer.byteLength(
          path.join(root, ".harness", `r-${dispatchId.slice("dispatch_".length)}.sock`),
        );
      assert.equal(workspaceSocketBytes > 104, true);
      const privateServer = net.createServer((socket) => {
        socket.on("data", (chunk) => socket.write(`ack:${chunk.toString("utf8")}`));
      });
      await listen(privateServer, route.endpoint);
      const spec = runtimeCallbackRelaySpec(dispatchId, route);
      assert.equal(Buffer.byteLength(spec.path) <= 104, true);
      const relay = createRuntimeCallbackRelay({ dispatchId, route, relayPath: spec.path });
      try {
        await relay.start();
        assert.equal(statSync(path.dirname(spec.path)).mode & 0o777, 0o700);
        assert.equal(await echo(relay.endpoint, "long-root-callback"), "ack:long-root-callback");
      } finally {
        await relay.stop();
        await closeServer(privateServer);
        assert.equal(existsSync(spec.path), false);
        removeTempRepository(parent);
      }
    },
  );

  test(
    "concurrent dispatch relays keep distinct endpoints and cleanup removes only its own socket",
    { skip: process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || process.platform === "win32" },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-callback-relay-pair-")),
        root = path.join(parent, "repo"),
        userRoot = path.join(parent, "daemon-user"),
        firstDispatch = uniqueDispatchId(),
        secondDispatch = uniqueDispatchId(),
        daemonId = "callback-relay-pair";
      mkdirSync(root, { recursive: true });
      mkdirSync(userRoot, { recursive: true });
      const route = { userRoot, daemonId, endpoint: `\0${path.basename(localUserDaemonEndpoint(userRoot, daemonId))}` },
        privateServer = net.createServer((socket) => {
          socket.on("data", (chunk) => socket.write(`ack:${chunk.toString("utf8")}`));
        });
      await listen(privateServer, route.endpoint);
      const firstSpec = runtimeCallbackRelaySpec(firstDispatch, route),
        secondSpec = runtimeCallbackRelaySpec(secondDispatch, route);
      assert.notEqual(firstSpec.path, secondSpec.path);
      const first = createRuntimeCallbackRelay({ dispatchId: firstDispatch, route, relayPath: firstSpec.path }),
        second = createRuntimeCallbackRelay({ dispatchId: secondDispatch, route, relayPath: secondSpec.path });
      try {
        await first.start();
        await second.start();
        await assert.equal(await echo(firstSpec.path, "first-dispatch"), "ack:first-dispatch");
        await assert.equal(await echo(secondSpec.path, "second-dispatch"), "ack:second-dispatch");
        removeRuntimeCallbackRelay(firstDispatch);
        assert.equal(existsSync(firstSpec.path), false);
        assert.equal(existsSync(secondSpec.path), true);
        await assert.equal(await echo(secondSpec.path, "second-still-live"), "ack:second-still-live");
      } finally {
        await first.stop();
        await second.stop();
        await closeServer(privateServer);
        assert.equal(existsSync(firstSpec.path), false);
        assert.equal(existsSync(secondSpec.path), false);
        removeTempRepository(parent);
      }
    },
  );

  for (const forceTerminate of [false, true])
    test(
      forceTerminate
        ? "adopted observer cleans up the relay after forced termination"
        : "observer release preserves a live relay until the worker settles",
      { skip: process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || process.platform === "win32", timeout: 60_000 },
      async () => {
        const parent = mkdtempSync(path.join(tmpdir(), "ha-callback-relay-release-")),
          root = path.join(parent, "repo"),
          userRoot = path.join(parent, "daemon-user"),
          daemonId = "callback-relay-release",
          dispatchId = uniqueDispatchId(),
          marker = path.join(parent, "provider-started"),
          settle = path.join(parent, "provider-settle"),
          executablePath = writeProviderExecutable(
            path.join(parent, "provider.mjs"),
            `import fs from "node:fs"; process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ endpoint: process.env.HARNESS_DAEMON_ENDPOINT, userRoot: process.env.HARNESS_DAEMON_USER_ROOT, daemonId: process.env.HARNESS_DAEMON_ID })); const timer = setInterval(() => { if (!fs.existsSync(${JSON.stringify(settle)})) return; clearInterval(timer); process.exit(0); }, 10);`,
          );
        mkdirSync(root, { recursive: true });
        mkdirSync(userRoot, { recursive: true });
        mkdirSync(path.join(root, ".harness", "runtime", "dispatches"), { recursive: true });
        writeFileSync(path.join(root, ".harness", "runtime", "dispatches", `${dispatchId}.jsonl`), "");
        const expectedEndpoint = localUserDaemonEndpoint(userRoot, daemonId),
          privateEndpoint = `\0${path.basename(expectedEndpoint)}`,
          route = { userRoot, daemonId, endpoint: privateEndpoint },
          privateServer = net.createServer((socket) => {
            socket.on("data", (chunk) => socket.write(`ack:${chunk.toString("utf8")}`));
          });
        await listen(privateServer, privateEndpoint);
        const spec = runtimeCallbackRelaySpec(dispatchId, route);
        let runtime: ReturnType<typeof launchNative> | null = null;
        try {
          runtime = launchNative(
            {
              definition: {
                schema: "agent-definition-snapshot/v1",
                configVersion: 1,
                instanceId: "codex-release",
                installationId: "installation-codex-release",
                kindId: "codex",
                providerId: "openai",
                model: "codex-model",
                reasoningEffort: null,
                endpointKind: "official",
                baseUrlHash: null,
                authMode: "subscription",
              },
              installation: {
                installationId: "installation-codex-release",
                kindId: "codex",
                executablePath,
                version: "1.0.0",
                observedAt: "2026-09-04T00:00:00.000Z",
              },
              executablePath,
              args: [],
              env: {
                HARNESS_DAEMON_USER_ROOT: userRoot,
                HARNESS_DAEMON_ID: daemonId,
                HARNESS_DAEMON_ENDPOINT: spec.path,
                HARNESS_DAEMON_RELAY: "1",
              },
              cwd: root,
              prompt: "",
            },
            { rootDir: root, dispatchId, callbackRelay: spec },
          );
          const startedRecord = await waitForArrival(
            () => {
              if (!existsSync(spec.path)) return null;
              try {
                return JSON.parse(readFileSync(marker, "utf8")) as {
                  endpoint: string;
                  userRoot: string;
                  daemonId: string;
                };
              } catch (error) {
                // The provider creates the marker inode before writing its bytes; a partial record is
                // not an arrival yet.
                if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
                throw error;
              }
            },
            (arrive) => {
              const stopMarker = watchFileArrival(marker)(arrive),
                stopSocket = watchFileArrival(spec.path)(arrive);
              return () => {
                stopMarker();
                stopSocket();
              };
            },
          );
          assert.deepEqual(startedRecord, { endpoint: spec.path, userRoot, daemonId });
          runtime.release?.();
          assert.equal(existsSync(spec.path), true);
          const adopted = adoptNativeProcess(root, dispatchId, runtime.pid);
          try {
            assert.equal(await echo(spec.path, "after-observer-release"), "ack:after-observer-release");
            if (forceTerminate) {
              await adopted.terminateTree?.();
              assert.equal(existsSync(spec.path), false);
              const records = readFileSync(
                path.join(root, ".harness", "runtime", "dispatches", `${dispatchId}.jsonl`),
                "utf8",
              );
              assert.equal(records.includes('"kind":"process_exit"'), false);
              assert.equal(records.includes('"kind":"process_descendants_terminated"'), true);
            }
          } finally {
            adopted.release?.();
          }
          writeFileSync(settle, "settle");
          await waitForArrival(() => (!existsSync(spec.path) ? true : null), watchFileArrival(spec.path));
        } finally {
          await runtime?.terminateTree?.();
          await closeServer(privateServer);
          assert.equal(existsSync(spec.path), false);
          removeTempRepository(parent);
        }
      },
    );

  test(
    "callback relay rejects mismatched routes, escaping paths, symlinked sockets, and foreign endpoints",
    { skip: process.platform === "win32" },
    () => {
      const root = path.resolve(".callback-relay-validation"),
        userRoot = path.join(root, "daemon-user"),
        route = {
          userRoot,
          daemonId: "callback-validation",
          endpoint: localUserDaemonEndpoint(userRoot, "callback-validation"),
        },
        dispatchId = "dispatch_abcdef0123456789abcdef01",
        spec = runtimeCallbackRelaySpec(dispatchId, route),
        mismatch = { ...route, endpoint: localUserDaemonEndpoint(path.join(root, "other-user"), route.daemonId) };
      removeTempRepository(root);
      mkdirSync(userRoot, { recursive: true });
      try {
        assert.throws(
          () => createRuntimeCallbackRelay({ dispatchId, route: mismatch, relayPath: spec.path }),
          /endpoint identity/u,
        );
        assert.throws(
          () => validateRuntimeCallbackRelayPath(dispatchId, path.join(root, "outside.sock")),
          /relay path is invalid/u,
        );
        assert.equal(
          resolveLocalDaemonEndpoint({
            userRoot,
            daemonId: route.daemonId,
            canonicalRoot: root,
            env: { HARNESS_DAEMON_ENDPOINT: spec.path, HARNESS_DAEMON_RELAY: "1" },
          }),
          spec.path,
        );
        // A foreign socket in the same workspace is not a valid relay target: the accepted
        // endpoint must sit under the per-user socket root with the per-dispatch name.
        const foreign = path.join(root, ".harness", `r-${dispatchId.slice("dispatch_".length)}.sock`);
        mkdirSync(path.dirname(foreign), { recursive: true });
        assert.throws(
          () =>
            resolveLocalDaemonEndpoint({
              userRoot,
              daemonId: route.daemonId,
              canonicalRoot: root,
              env: { HARNESS_DAEMON_ENDPOINT: foreign, HARNESS_DAEMON_RELAY: "1" },
            }),
          /daemon_target_conflict/u,
        );
      } finally {
        removeTempRepository(root);
      }
      // A symlinked socket file at the relay path is refused at materialization instead of
      // being unlinked or bound through.
      const symlinkDispatch = uniqueDispatchId(),
        symlinkRoute = { userRoot, daemonId: "callback-validation", endpoint: route.endpoint },
        symlinkSpec = runtimeCallbackRelaySpec(symlinkDispatch, symlinkRoute);
      try {
        symlinkSync(path.join(root, "outside"), symlinkSpec.path);
        assert.throws(
          () =>
            createRuntimeCallbackRelay({
              dispatchId: symlinkDispatch,
              route: symlinkRoute,
              relayPath: symlinkSpec.path,
            }),
          /must not be a symbolic link/u,
        );
      } finally {
        rmSync(symlinkSpec.path, { force: true });
        removeTempRepository(root);
      }
    },
  );

  test("stale callback relay cleanup removes only its validated dispatch socket", () => {
    const keptDispatch = uniqueDispatchId(),
      removedDispatch = uniqueDispatchId(),
      keptPath = path.join(perUserSocketRoot(), `r-${keptDispatch.slice("dispatch_".length)}.sock`),
      removedPath = path.join(perUserSocketRoot(), `r-${removedDispatch.slice("dispatch_".length)}.sock`);
    mkdirSync(path.dirname(keptPath), { recursive: true, mode: 0o700 });
    writeFileSync(removedPath, "stale");
    try {
      removeRuntimeCallbackRelay(removedDispatch);
      assert.equal(existsSync(removedPath), false);
      writeFileSync(keptPath, "live");
      removeRuntimeCallbackRelay(removedDispatch);
      assert.equal(existsSync(keptPath), true);
    } finally {
      rmSync(removedPath, { force: true });
      rmSync(keptPath, { force: true });
    }
  });

  async function withJsonRpcClient(endpoint: string, fn: (client: JsonRpcLineClient) => Promise<void>): Promise<void> {
    const socket = await connectSocket(endpoint),
      client = new JsonRpcLineClient(socket, socket);
    try {
      await client.request("protocol.hello", {
        protocolVersion: currentDaemonProtocolVersion,
        buildCommit: daemonBuildStamp().commit,
      });
      await fn(client);
    } finally {
      client.close();
      socket.destroy();
    }
  }

  const closeServer = (server: net.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

  async function connectSocket(endpoint: string): Promise<net.Socket> {
    return await new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      socket.once("connect", () => resolve(socket));
      socket.once("error", reject);
    });
  }

  async function echo(endpoint: string, payload: string): Promise<string> {
    const client = await connectSocket(endpoint);
    try {
      const response = new Promise<string>((resolve) =>
        client.once("data", (chunk) => resolve(chunk.toString("utf8"))),
      );
      client.write(payload);
      return await response;
    } finally {
      client.destroy();
    }
  }

  async function listen(server: net.Server, endpoint: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once("error", onError);
      server.listen(endpoint, () => {
        server.off("error", onError);
        resolve();
      });
    });
  }
});

// Consolidated verbatim from packages/daemon/test/runtime-prelaunch-selection.integration.test.ts
describe("runtime-prelaunch-selection", () => {
  const binding = withPolicyGroup(
    {
      actor: { principal: { personId: "selection-operator" }, executor: null },
      source: "local" as const,
    },
    "admin",
  );

  for (const route of ["agent", "schedule"] as const) {
    for (const state of ["first-ready", "first-unavailable", "all-unavailable"] as const) {
      test(`${route} prepares candidates before any launch: ${state}`, async () => {
        const root = mkdtempSync(path.join(tmpdir(), "ha-prelaunch-selection-")),
          repoId = workspaceId(`prelaunch-selection-${route}-${state}`),
          first = { ...definition, instanceId: "codex-first" },
          second = { ...definition, instanceId: "claude-second", kindId: "claude" as const, model: "GLM-5.3" },
          attempted: string[] = [],
          launched: string[] = [];
        initHarnessRepo(
          root,
          "prelaunch-selection",
          [first, second].map(({ instanceId }) => ({ instanceId, enabled: true })),
        );
        const ports = scheduleRuntimePorts(),
          cell = await openRepoCell({
            repoId,
            rootDir: canonicalRoot(root),
            ownerId: "selection-test",
            runtimeDaemonRoute: {
              userRoot: path.join(root, ".daemon"),
              daemonId: "selection-test",
              endpoint: path.join(root, ".daemon", "daemon.sock"),
            },
            runtimeInstances: () =>
              [first, second].map((selected) => ({
                ...ports.runtimeInstances()[0],
                instanceId: selected.instanceId,
                kindId: selected.kindId,
                models: [selected.model],
                defaultModel: selected.model,
              })),
            prepareRuntimeLaunch: async (instanceId, request) => {
              assert.equal(launched.length, 0, "no worker starts while candidates are being prepared");
              attempted.push(instanceId);
              if (state === "all-unavailable" || (state === "first-unavailable" && instanceId === first.instanceId))
                throw Object.assign(new Error(`Sign in ${instanceId}`), { code: "runtime_subscription_required" });
              const selected = instanceId === first.instanceId ? first : second;
              return {
                ...(await ports.prepareRuntimeLaunch(instanceId, request)),
                definition: selected,
                installation: {
                  installationId: selected.installationId,
                  kindId: selected.kindId,
                  executablePath: "/opt/test/codex",
                  version: "1.0.0",
                  observedAt: "2026-10-09T00:00:00.000Z",
                },
              };
            },
            runtimeLaunch: (launch) => {
              launched.push(launch.prompt);
              return {
                pid: syntheticStoppedPid(launched.length),
                onOutput: () => undefined,
                onErrorOutput: () => undefined,
                onExit: () => undefined,
                terminate: () => undefined,
              };
            },
          });
        try {
          await cell.run(
            {
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id: "ordered-agent",
                name: "Ordered Agent",
                instructions: "Inspect.",
                runtimes: [
                  { type: first.kindId, model: first.model },
                  { type: second.kindId, model: second.model },
                ],
              },
            },
            binding,
          );
          if (route === "schedule") {
            const created = await cell.run(
              {
                kind: "schedule-create",
                scheduleId: "ordered-probe",
                name: "Ordered probe",
                mode: "detect",
                everyMs: 60_000,
                agentId: "ordered-agent",
                mission: "Inspect.",
                idempotencyKey: "create",
              },
              binding,
            );
            assert.equal(created.outcome, "applied");
            const target = (created as unknown as { schedule: { spec: { target: object } } }).schedule.spec.target;
            assert.equal(Object.hasOwn(target, "runtimeInstanceId"), false);
            assert.equal(Object.hasOwn(target, "model"), false);
          }
          const run = () =>
            route === "agent"
              ? cell.spawnRuntime(
                  { agentId: "ordered-agent", prompt: "Inspect.", cwd: { scope: "repo-root" }, dispatchKey: "run" },
                  binding,
                )
              : cell.run({ kind: "schedule-run-now", scheduleId: "ordered-probe", idempotencyKey: "run" }, binding);
          if (state === "all-unavailable") {
            if (route === "agent")
              await assert.rejects(
                run(),
                /codex-first: runtime_subscription_required.*claude-second: runtime_subscription_required/u,
              );
            else {
              const result = await run();
              const schedule = (
                result as unknown as { schedule: { status: { lastRun: { outcome: string; detail: string } } } }
              ).schedule;
              assert.equal(schedule.status.lastRun.outcome, "failed");
              assert.match(
                schedule.status.lastRun.detail,
                /codex-first: runtime_subscription_required.*claude-second: runtime_subscription_required/u,
              );
            }
            assert.equal(launched.length, 0);
          } else {
            const receipt = await run();
            assert.equal(receipt.outcome, "applied");
            assert.equal(launched.length, 1);
            const runtimeSessionId =
              route === "agent"
                ? String(receipt.runtimeSessionId)
                : (receipt as unknown as { schedule: { status: { activeRun: { runtimeSessionId: string } } } }).schedule
                    .status.activeRun.runtimeSessionId;
            const { session } = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
            const selected = state === "first-ready" ? first : second;
            assert.equal(session.instanceId, selected.instanceId);
            assert.equal(session.kindId, selected.kindId);
            assert.equal(session.definitionSnapshot?.model, selected.model);
          }
          assert.deepEqual(
            attempted,
            state === "first-ready" ? [first.instanceId] : [first.instanceId, second.instanceId],
          );
        } finally {
          await cell.close();
          removeTempRepository(root);
        }
      });
    }
  }

  test("runtime dispatch matches a custom node provider without a repository allowlist", () => {
    assert.deepEqual(
      resolveRuntimeInstanceCandidates({
        agent: {
          id: "worker",
          name: "worker",
          instructions: "work",
          runtimes: [{ type: "codex", model: "test-model" }],
        },
        instances: [
          {
            instanceId: "codex-api",
            kindId: "codex",
            providerId: "openai",
            models: ["test-model"],
            defaultModel: "test-model",
            enabled: true,
            authReadiness: { status: "ready", code: null, hint: null },
          } as never,
        ],
        sessions: [],
      }),
      ["codex-api"],
    );
  });

  test("project A admits codex-api while project B refuses it without changing either project setting", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-projects-")),
      userRoot = path.join(parent, "user"),
      uid = process.getuid?.() ?? 0,
      auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
      } as const,
      installation = {
        installationId: "installation-projects",
        kindId: "codex" as const,
        executablePath: writeProviderExecutable(path.join(parent, "provider.mjs"), "process.exit(0);\n"),
        version: "1.0.0",
        observedAt: "2026-10-11T00:00:00.000Z",
      };
    openRuntimeInstanceStore({ userRoot, discover: () => [installation] }).create({
      schemaVersion: 2,
      instanceId: "codex-api",
      name: "Codex API",
      kindId: "codex",
      installationId: installation.installationId,
      providerId: "openai",
      models: ["test-model"],
      defaultModel: "test-model",
      enabled: true,
      codex: {},
      auth: { mode: "subscription" },
    });
    signInPolicyTestUser(userRoot, "owner", ["project-a", "project-b"], "admin");
    for (const repoId of ["project-a", "project-b"]) {
      const rootDir = path.join(parent, repoId);
      cloneGoldenGitRepo(rootDir, { variant: "store" });
      writeFileSync(
        path.join(rootDir, "harness/harness.yaml"),
        "layout:\n  authoredRoot: harness\n" +
          (repoId === "project-b" ? "settings:\n  runtime:\n    allowedInstances: []\n" : ""),
      );
      registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
      if (repoId === "project-b") {
        writeFileSync(
          path.join(rootDir, ".harness/settings.local.json"),
          JSON.stringify({
            schema: "settings-local/v1",
            locale: "en-US",
            runtime: { allowedInstances: [] },
          }),
        );
      }
    }
    let launches = 0;
    const host = await openDaemonHost({
      daemonId: "runtime-projects",
      userRoot,
      runtimeDiscover: () => [installation],
      runtimeLaunch: () => {
        launches += 1;
        return {
          pid: syntheticStoppedPid(launches),
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        };
      },
    });
    try {
      await host.attachmentsSettled();
      const read = (repoId: string) => host.read(repoId, "repo.settings.read", {}, auth),
        beforeA = await read("project-a"),
        beforeB = await read("project-b"),
        payload = {
          runtimeInstanceId: "codex-api",
          prompt: "Project isolation",
          taskId: null,
          cwd: { scope: "repo-root" },
        },
        accepted = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId: "project-a" },
          payload: { ...payload, dispatchKey: "project-a" },
        }),
        rejected = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId: "project-b" },
          payload: { ...payload, dispatchKey: "project-b" },
        });
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      assert.equal(rejected.code, "runtime_instance_not_allowed", JSON.stringify(rejected));
      assert.match(
        String(rejected.rejectionExplanation),
        /codex-api.*not allowed[\s\S]*Allowed instances: none[\s\S]*ha settings update/u,
      );
      assert.doesNotMatch(JSON.stringify(rejected), /Sign in with Keycloak/u);
      assert.equal(launches, 1);
      assert.deepEqual((await read("project-a")).lastChanged, beforeA.lastChanged);
      assert.deepEqual((await read("project-b")).lastChanged, beforeB.lastChanged);
      assert.equal(beforeA.settings.runtime?.allowedInstances, undefined);
      assert.deepEqual(beforeB.settings.runtime?.allowedInstances, []);
      t.diagnostic(`project-b-rejection ${JSON.stringify(rejected)}`);
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("instance tier defaults, persists, updates and rejects invalid input without changing stored configuration", () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-tier-"));
    const open = () =>
      openRuntimeInstanceStore({
        userRoot,
        platform: "darwin",
        env: { HOME: path.join(userRoot, "operator") },
        discover: () => [
          {
            installationId: "agy-test",
            kindId: "agy",
            executablePath: "/test/agy",
            version: "1.1.15",
            observedAt: "2026-11-14T00:00:00.000Z",
          },
        ],
      });
    try {
      const store = open();
      const created = store.command({
        kind: "runtime-instance-create",
        instanceId: "pro",
        name: "Pro",
        kindId: "agy",
        providerId: "google",
        models: ["Hydrogen"],
        authMode: "subscription",
        credentialSource: "instance",
      }).instance as Record<string, unknown>;
      assert.equal(created.tier, 1);
      store.command({ kind: "runtime-instance-update", instanceId: "pro", tier: 2 });
      assert.equal(open().read("pro").tier, 2);
      for (const tier of [0, 10, 1.5, "2", null]) {
        assert.throws(() => store.command({ kind: "runtime-instance-update", instanceId: "pro", tier }), {
          code: "invalid_runtime_tier",
        });
        assert.throws(
          () =>
            store.command({
              kind: "runtime-instance-create",
              instanceId: "invalid",
              name: "Invalid",
              kindId: "agy",
              providerId: "google",
              models: ["Hydrogen"],
              authMode: "subscription",
              credentialSource: "instance",
              tier,
            }),
          { code: "invalid_runtime_tier" },
        );
        assert.equal(store.read("pro").tier, 2);
      }
      const repoA = openDaemonRuntimePorts({ instances: store }),
        repoB = openDaemonRuntimePorts({ instances: store });
      repoA.runtimeInstanceDispatchState!.recordDispatch("pro");
      assert.equal(repoB.runtimeInstanceDispatchState!.lastDispatchedAt.get("pro"), 1);
      assert.equal(
        open().runtimeInstanceDispatchState.lastDispatchedAt.size,
        0,
        "daemon restart resets transient recency rather than reading history",
      );
    } finally {
      removeTempRepository(userRoot);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/runtime-explicit-stop-start-adoption.integration.test.ts
describe("runtime-explicit-stop-start-adoption", () => {
  const repoRoot = path.resolve("packages/daemon/test/../../..");

  test(
    "an old-build runtime survives release restart, is adopted and continues authorized writes",
    { timeout: 120_000 },
    async () => {
      const scratch = mkdtempSync(path.join(tmpdir(), "ha-runtime-stop-start-")),
        repo = path.join(scratch, "repo"),
        userRoot = path.join(scratch, "user"),
        bin = path.join(scratch, "bin"),
        repoId = "runtime-stop-start",
        daemonId = `runtime-stop-start-${process.pid}`,
        release = path.join(scratch, "write-after-adoption"),
        writeResult = path.join(scratch, "worker-write.json"),
        oldCliStamp = path.join(scratch, "release-A.mjs"),
        waitFor = <T>(read: () => T | null): Promise<T> => waitForArrival(read, watchDirectoryArrival(scratch)),
        oldCliIdentity = path.join(scratch, "release-A-identity.json");
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });
      // Runtime isolation intentionally drops HARNESS_BUILD_COMMIT. Freeze the old source CLI's
      // stamp in its own launch entry, and record the actual cached identity used by its hello.
      writeFileSync(
        oldCliStamp,
        `process.env.HARNESS_BUILD_COMMIT = "release-A";\n` +
          `const {daemonBuildStamp} = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "packages/daemon/src/daemon-host/build-identity.ts")).href)});\n` +
          `const {writeFileSync} = await import("node:fs"); writeFileSync(${JSON.stringify(oldCliIdentity)}, JSON.stringify(daemonBuildStamp()));\n`,
      );
      await signInProcessPolicyTestUser(userRoot, "owner", [repoId], "admin");
      writeProviderExecutable(
        path.join(bin, "codex"),
        `const fs = require("node:fs");\n` +
          `if (process.argv[2] === "--version") { console.log("codex 0.0.0-stop-start"); process.exit(0); }\n` +
          `if (process.argv[2] === "login" && process.argv[3] === "status") process.exit(0);\n` +
          `fs.readFileSync(0, "utf8");\n` +
          `console.log(JSON.stringify({ type: "thread.started", thread_id: "stop-start-session" }));\n` +
          `console.log(JSON.stringify({ type: "item.completed", item: { id: "live", type: "agent_message", text: "alive" } }));\n` +
          `let wrote = false; setInterval(() => { if (wrote || !fs.existsSync(${JSON.stringify(release)})) return; wrote = true; const result = require("node:child_process").spawnSync(process.execPath, ${JSON.stringify(["--import", oldCliStamp, path.join(repoRoot, "packages/cli/src/index.ts"), "--root", repo, "--json", "task", "create", "--title", "Adopted worker write", "--preset", "docs-task", "--risk-tier", "low", "--plan-file", "session-plan.md"])}, {env: process.env, encoding: "utf8"}); fs.writeFileSync(${JSON.stringify(writeResult)}, JSON.stringify({buildCommit: JSON.parse(fs.readFileSync(${JSON.stringify(oldCliIdentity)}, "utf8")).commit, status: result.status, stdout: result.stdout, stderr: result.stderr})); }, 100);\n`,
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: path.join(scratch, "home"),
        GIT_CONFIG_GLOBAL: "/dev/null",
        HARNESS_ACTOR: "agent:runtime-stop-start-test",
        HARNESS_BUILD_COMMIT: "release-A",
        HARNESS_DAEMON_USER_ROOT: userRoot,
        HARNESS_DAEMON_ID: daemonId,
        HARNESS_DAEMON_REPO_ID: repoId,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      };
      // CLI service startup deliberately resolves the built bin. Start source entries explicitly so
      // each process resolves its own immutable test build stamp instead of the runner's dist marker.
      const daemonChildren: ReturnType<typeof spawn>[] = [];
      const start = async (buildCommit: string) => {
        const child = spawn(
          process.execPath,
          [
            path.join(repoRoot, "packages/daemon/src/daemon-host/bin.ts"),
            "--service",
            "--user-root",
            userRoot,
            "--daemon-id",
            daemonId,
          ],
          {
            cwd: repo,
            env: { ...env, HARNESS_BUILD_COMMIT: buildCommit },
            stdio: "ignore",
          },
        );
        daemonChildren.push(child);
        return waitFor(() => {
          assert.equal(child.exitCode, null, "source daemon exited during startup");
          const status = cliMaybe(repo, env, ["daemon", "status"]).receipt;
          return status.ok === true && status.build?.commit === buildCommit ? status : null;
        });
      };
      let dispatchId = "";
      let runtimeSessionId = "";
      let workerPid: number | null = null;
      const readStartedWorkerPid = (): number | null => {
        if (!dispatchId) return null;
        try {
          const record = readDispatchStream(repo, dispatchId)?.records.find(
            (entry) => entry.kind === "process_started",
          );
          return typeof record?.pid === "number" && Number.isInteger(record.pid) && record.pid > 0 ? record.pid : null;
        } catch (error) {
          consumeKnownError(error);
          return null;
        }
      };
      try {
        await start("release-A");
        cli(repo, env, ["init", "--repo-id", repoId, "--person-id", "owner", "--display-name", "Owner"]);
        const inventory = cli(repo, env, ["runtime", "instance", "list"]),
          installation = inventory.installations.find(
            (row: { kindId?: string; version?: string }) =>
              row.kindId === "codex" && row.version === "codex 0.0.0-stop-start",
          );
        assert.ok(installation, JSON.stringify(inventory));
        cli(repo, env, [
          "runtime",
          "instance",
          "create",
          "--id",
          "stop-start-runtime",
          "--name",
          "Stop Start Runtime",
          "--kind",
          "codex",
          "--installation",
          installation.installationId,
          "--provider",
          "openai",
          "--model",
          "test-model",
          "--auth",
          "subscription",
        ]);
        cli(repo, { ...env, HARNESS_ACTOR: undefined }, [
          "settings",
          "update",
          "--runtime-allowed-instance",
          "stop-start-runtime",
        ]);
        writeFileSync(path.join(repo, "session-plan.md"), realizedTaskPlan("Adopted worker write"));
        const spawned = cli(repo, env, [
          "runtime",
          "run",
          "stop-start-runtime",
          "--prompt",
          "hold across stop start",
          "--detach",
        ]);
        runtimeSessionId = String(spawned.runtimeSessionId);
        dispatchId = String(spawned.dispatchId);
        const initial = await waitFor(() => {
          const status = cliMaybe(repo, env, ["runtime", "status", runtimeSessionId]).receipt;
          return status.session?.liveness === "live" ? status : null;
        });
        workerPid = await waitFor(readStartedWorkerPid);
        const samples: Array<{ at: string; alive: boolean }> = [],
          stopAt = new Date().toISOString(),
          stop = cli(repo, env, ["daemon", "stop"]),
          startAt = new Date().toISOString(),
          restarted = await start("release-B"),
          daemonAfter = cli(repo, env, ["daemon", "status"]);
        samples.push({ at: stopAt, alive: daemonProcessAlive(workerPid) });
        // Allow one microtask/tick after restart adoption and check liveness directly without
        // burning 60s of wall clock in an arbitrary sleep window.
        await new Promise<void>((resolve) => setImmediate(resolve));
        samples.push({ at: new Date().toISOString(), alive: daemonProcessAlive(workerPid) });
        const adopted = cli(repo, env, ["runtime", "status", runtimeSessionId]);
        assert.equal(
          daemonProcessAlive(workerPid),
          true,
          "worker-host must survive explicit stop/start and observation window",
        );
        assert.equal(adopted.session?.liveness, "live");
        assert.equal(daemonAfter.build?.commit, "release-B");
        // The original worker, credential, relay and stamped release-A CLI remain unchanged.
        writeFileSync(release, "write now");
        const written = await waitFor(() =>
          existsSync(writeResult) ? JSON.parse(readFileSync(writeResult, "utf8")) : null,
        );
        assert.equal(written.buildCommit, "release-A");
        assert.equal(written.status, 0, JSON.stringify(written));
        const receipt = JSON.parse(written.stdout);
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        const created = makeTaskEventReader({ repoId, rootDir: repo })
          .read()
          .events.find((entry) => entry.type === "task_bootstrapped" && entry.opId === receipt.opId);
        assert.equal(created?.actor.principal.personId, "owner");
        assert.equal(created?.actor.executor?.id, `runtime-session:${runtimeSessionId}`);
        console.log(
          `RELEASE_ADOPTION_WRITE ${JSON.stringify({ oldBuild: written.buildCommit, daemonBuild: daemonAfter.build, workerPid, taskId: receipt.taskId, outcome: receipt.outcome, actor: created?.actor })}`,
        );
        const cancellation = cli(repo, env, ["runtime", "cancel", runtimeSessionId]),
          settled = await waitFor(() => {
            const status = cliMaybe(repo, env, ["runtime", "status", runtimeSessionId]).receipt;
            return status.session?.liveness === "exited" ? status : null;
          });
        console.log(
          `STOP_START_EVIDENCE ${JSON.stringify({ stopAt, stop, startAt, restarted, daemonAfter, workerPid, samples, initial, adopted, cancellation, settled })}`,
        );
        assert.equal(
          samples.every((sample) => sample.alive),
          true,
          JSON.stringify(samples),
        );
        assert.equal(daemonProcessAlive(workerPid), false, "worker-host must exit after adopted runtime cancellation");
      } finally {
        workerPid ??= readStartedWorkerPid();
        if (
          runtimeSessionId &&
          (workerPid === null || daemonProcessAlive(process.platform === "win32" ? workerPid : -workerPid))
        ) {
          try {
            cliMaybe(repo, env, ["runtime", "cancel", runtimeSessionId]);
          } catch (error) {
            consumeKnownError(error);
          }
        }
        rmSync(release, { force: true });
        try {
          cliMaybe(repo, env, ["daemon", "stop", "--force"]);
        } catch (error) {
          consumeKnownError(error);
        }
        for (const child of daemonChildren) {
          if (child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch (error) {
              consumeKnownError(error);
            }
          }
        }
        workerPid ??= readStartedWorkerPid();
        if (workerPid !== null) {
          const workerTarget = process.platform === "win32" ? workerPid : -workerPid;
          if (daemonProcessAlive(workerTarget)) {
            try {
              process.kill(workerTarget, "SIGKILL");
            } catch (error) {
              consumeKnownError(error);
            }
          }
        }
        removeTempRepository(scratch);
      }
    },
  );

  function cli(root: string, env: NodeJS.ProcessEnv, args: readonly string[]): any {
    const result = cliMaybe(root, env, args);
    assert.equal(result.status, 0, `${result.stderr}\n${JSON.stringify(result.receipt)}`);
    return result.receipt;
  }

  function cliMaybe(root: string, env: NodeJS.ProcessEnv, args: readonly string[]) {
    const result = spawnSync(
      process.execPath,
      [path.join(repoRoot, "packages/cli/src/index.ts"), "--root", root, "--json", ...args],
      {
        encoding: "utf8",
        env,
        timeout: 60_000,
      },
    );
    return {
      status: result.status,
      receipt: result.stdout.trim() ? JSON.parse(result.stdout) : {},
      stderr: result.stderr,
    };
  }
});
