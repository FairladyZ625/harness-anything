// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  actionDeclarations,
  effectivePolicyGroupScopes,
  resolveHarnessLayout,
  runtimeDefinitionSnapshotArtifact,
  sha256Bytes,
} from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { waitForDurableCondition } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { probeSuccessExecutable } from "./fixtures/runtime-stub.ts";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { createIdentitySession as createEdgeIdentitySession } from "../src/daemon-host/identity-session.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import type { FleetDescriptor } from "../src/daemon-host/fleet/command-protocol.ts";
import { forward } from "../src/daemon-host/fleet/forwarding-port.ts";
import { forwardingIntentForAction } from "../src/daemon-host/fleet/forwarding-intent.ts";
import { openPeer, readFleetOperationalClient } from "../src/daemon-host/fleet/peer.ts";
import { parseNodeAutoDispatchSnapshot } from "../src/daemon-host/node-auto-dispatch.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { readRuntimeExecutionPrincipal } from "../src/daemon-host/runtime-execution-principal-store.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { definition as fixtureRuntimeDefinition } from "./fixtures/runtime-ingress.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { git } from "./fleet-runtime-recovery.fixtures.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { applyFleetMirrorCut, locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { definition as scheduleRuntimeDefinition } from "./schedule-actions.fixtures.ts";
import * as fleetReviewRestartRecoveryCases from "./fleet-review-restart-recovery.cases.ts";

function fixtureProbeExecutable(rootDir: string): string {
  if (process.platform !== "win32") return "/usr/bin/true";
  const binDir = path.join(rootDir, "fixture-bin");
  mkdirSync(binDir, { recursive: true });
  const stub = path.join(binDir, "codex-probe-ok.cmd");
  writeFileSync(stub, "@exit /b 0\r\n", "utf8");
  return stub;
}

test(
  "remote-edge owner rework dispatches its selected worker and accepts task-id queue steer",
  { timeout: 90_000 },
  async (t) => {
    let probeExecutable = "/usr/bin/true";
    const installation = () => ({
      installationId: "edge-review-forward-install",
      kindId: "codex" as const,
      executablePath: probeExecutable,
      version: "1.0.0",
      observedAt: "2026-11-07T00:00:00.000Z",
    });
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, false, {
      runtimeDiscover: () => [installation()],
    });
    probeExecutable = fixtureProbeExecutable(f.root);
    const identity = createIdentitySession(f.userRoot),
      centerIdentity = await identity.center();
    await centerIdentity.provider.syncBasePolicy(centerIdentity.accessToken);
    const policyGroups = await centerIdentity.provider.readPolicyGroups(centerIdentity.accessToken),
      adminUserId = await centerIdentity.provider.findUserId(centerIdentity.accessToken, "person-one");
    assert.ok(adminUserId, "the edge operator must have a Keycloak user account");
    f.owners.keycloak.revoke(
      "person-one",
      "lease-repo",
      actionDeclarations.map((declaration) => declaration.kind),
    );
    await f.owners.keycloak.permit("person-one", "lease-repo", effectivePolicyGroupScopes(policyGroups, "contributor"));
    await f.owners.keycloak.permit("person-one", "lease-repo", ["runtime-steer"]);
    await centerIdentity.provider.writeGrant(
      centerIdentity.accessToken,
      { groupId: "maintainer", resource: "lease-repo", userIds: [adminUserId] },
      effectivePolicyGroupScopes(policyGroups, "maintainer"),
    );
    await centerIdentity.provider.writeGrant(
      centerIdentity.accessToken,
      { groupId: "admin", resource: "@fleet", userIds: [adminUserId] },
      effectivePolicyGroupScopes(policyGroups, "admin"),
    );
    const vertical = await f.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuthFixture());
    assert.equal(vertical.outcome, "applied", JSON.stringify(vertical));
    await registerFixtureRuntimeInstance(f.host, "lease-repo", localAuthFixture(), {
      instanceId: installation().installationId,
      name: "Edge review forward runtime",
      kindId: installation().kindId,
      installationId: installation().installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      authMode: "subscription",
    });
    const installed = await f.host.run(
      "lease-repo",
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "edge-review-forward-worker",
          name: "Edge review forward worker",
          instructions: "Implement the edge task and record evidence.",
          runtimes: [{ type: "codex", model: "gpt-5.6-sol" }],
          role: "worker",
        },
      },
      localAuthFixture(),
    );
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    const operatorAgent = await f.host.run(
      "lease-repo",
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "edge-review-forward-operator",
          name: "Edge review forward operator",
          instructions: "Keep the authenticated operator session available for the manual review request.",
          runtimes: [{ type: "codex", model: "gpt-5.6-sol" }],
          role: "worker",
        },
      },
      localAuthFixture(),
    );
    assert.equal(operatorAgent.outcome, "applied", JSON.stringify(operatorAgent));
    const fallbackWorker = await f.host.run(
      "lease-repo",
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "edge-review-forward-default",
          name: "Edge review forward default worker",
          instructions: "This worker is the deterministic fallback for the edge rework fixture.",
          runtimes: [{ type: "codex", model: "gpt-5.6-sol" }],
          role: "worker",
        },
      },
      localAuthFixture(),
    );
    assert.equal(fallbackWorker.outcome, "applied", JSON.stringify(fallbackWorker));
    const defaultWorker = await f.host.run(
      "lease-repo",
      { kind: "settings-update", roles: { defaultWorker: "edge-review-forward-default" } },
      localAuthFixture(),
    );
    assert.equal(defaultWorker.outcome, "applied", JSON.stringify(defaultWorker));
    const launches: {
      readonly dispatchId: string;
      readonly env: NodeJS.ProcessEnv;
      exit?: (code: number | null) => void;
    }[] = [];
    const edge = await fleetEdgeHostFixture(t, f, {
      name: "review-forward-edge",
      runtimeDiscover: () => [installation()],
      personId: "person-one",
      runtimeLaunch: (prepared, persistence) => {
        const launched = { dispatchId: persistence.dispatchId, env: prepared.env },
          pid = syntheticStoppedPid(launches.length);
        launches.push(launched);
        recordStoppedFixtureContainment(persistence, pid);
        return {
          pid,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            launched.exit = listener;
          },
          terminate: () => launched.exit?.(0),
        };
      },
    });
    const syncEdgeReplica = () =>
      catchUpReplica({
        ...f.peer("node-one"),
        viewRoot: edge.viewRoot,
        diskQuotaBytes: 64 * 1024 * 1024,
      });
    await syncEdgeReplica();
    await registerFixtureRuntimeInstance(edge.host, "lease-repo", localAuthFixture(), {
      instanceId: installation().installationId,
      name: "Edge review forward runtime",
      kindId: installation().kindId,
      installationId: installation().installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      authMode: "subscription",
    });
    const taskId = "task-edge-review-forward",
      created = await edge.command({
        kind: "task-create",
        taskId,
        title: "Edge review forwarding",
        presetId: "docs-task",
      });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const packagePath = String(
      created.packagePath ?? (created.receipt as Record<string, unknown> | undefined)?.packagePath,
    );
    assert.ok(packagePath && packagePath !== "undefined", JSON.stringify(created));
    await realizeTaskPlanFixture(
      f.repo,
      packagePath,
      (planPath) => f.host.run("lease-repo", { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
      "Edge review forwarding",
    );
    const firstExecution = "execution-edge-review-forward-0",
      started = await edge.command({ kind: "task-start", taskId, executionId: firstExecution });
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    await syncEdgeReplica();
    mkdirSync(path.dirname(path.join(edge.edgeRoot, "harness", packagePath, "closeout.md")), { recursive: true });
    writeFileSync(
      path.join(edge.edgeRoot, "harness", packagePath, "closeout.md"),
      "## Summary\nFirst edge delivery.\n## Verification\nEdge fixture.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nReview forwarding.\n",
    );
    const firstSubmit = await edge.command({ kind: "task-submit", taskId, executionId: firstExecution });
    assert.equal(firstSubmit.outcome, "applied", JSON.stringify(firstSubmit));
    await syncEdgeReplica();
    const firstCut = makeTaskEventReader({ repoId: "lease-repo", rootDir: f.repo })
      .read()
      .events.findLast(
        (event) => event.type === "execution_submitted" && event.payload.execution.executionId === firstExecution,
      );
    assert.ok(firstCut?.type === "execution_submitted" && firstCut.payload.execution.submission);
    const reportDir = path.join(edge.edgeRoot, "harness", packagePath, "artifacts", "reports");
    mkdirSync(reportDir, { recursive: true });
    const annotateReport = `${packagePath}/artifacts/reports/dispatch_annotate.md`;
    writeFileSync(
      path.join(edge.edgeRoot, "harness", ...annotateReport.split("/")),
      "# Edge-only annotate report\n\nThis local report must stay on the edge.\n",
    );
    const annotated = await edge.command({
      kind: "task-annotate",
      taskId,
      executionId: firstExecution,
      note: "The owner confirmed the posted edge cut.",
    });
    assert.equal(annotated.outcome, "applied", JSON.stringify(annotated));
    assert.equal(
      locateFleetMirrorView(edge.viewRoot, "lease-repo", "node-one", { entryPaths: [annotateReport] })?.entries.has(
        annotateReport,
      ),
      false,
      "the edge-only report must not be written to the canonical task package",
    );
    const reworkReport = `${packagePath}/artifacts/reports/dispatch_rework.md`;
    writeFileSync(
      path.join(edge.edgeRoot, "harness", ...reworkReport.split("/")),
      "# Edge-only rework report\n\nThis local report must stay on the edge.\n",
    );
    const reworkFailures: string[] = [],
      selectedAgentId = "edge-review-forward-worker",
      longReason = "边".repeat(600);
    let returned: Record<string, unknown> | undefined;
    try {
      returned = await edge.command({ kind: "task-rework", taskId, reason: longReason, agentId: selectedAgentId });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      reworkFailures.push(`600-character rework reason was rejected: ${detail}`);
      t.diagnostic(`修前复现 rework 长 reason：${detail}`);
    }
    if (returned?.outcome !== "applied") {
      const detail = returned
        ? String(returned.rejectionExplanation ?? JSON.stringify(returned))
        : "the edge command did not return a receipt";
      if (!reworkFailures.some((failure) => failure.startsWith("600-character rework reason")))
        reworkFailures.push(`600-character rework reason was rejected: ${detail}`);
      t.diagnostic(`修前复现 rework 长 reason：${detail}`);
      returned = await edge.command({
        kind: "task-rework",
        taskId,
        reason: "边".repeat(205),
        agentId: selectedAgentId,
      });
    }
    assert.ok(returned);
    assert.equal(returned.outcome, "applied", JSON.stringify(returned));
    assert.equal(
      locateFleetMirrorView(edge.viewRoot, "lease-repo", "node-one", { entryPaths: [reworkReport] })?.entries.has(
        reworkReport,
      ),
      false,
      "the rework command must not publish the edge-only report",
    );
    await syncEdgeReplica();
    const readReworkCandidates = async () => {
        const snapshot = await readFleetOperationalClient({
          ...f.peer("node-one"),
          method: "repo.tasks.autoDispatchCandidates",
          payload: {},
        });
        return parseNodeAutoDispatchSnapshot(snapshot).candidates.filter(
          (candidate) => candidate.taskId === taskId && candidate.kind === "rework",
        );
      },
      findReworkDispatchEvent = () =>
        makeTaskEventReader({ repoId: "lease-repo", rootDir: f.repo })
          .read()
          .events.findLast(
            (event) =>
              event.type === "runtime_dispatch_requested" &&
              event.payload.taskId === taskId &&
              event.payload.role !== "reviewer" &&
              event.payload.executionId !== firstExecution,
          ),
      candidates = await readReworkCandidates(),
      candidate = candidates[0],
      alreadyDispatched = candidate ? undefined : findReworkDispatchEvent();
    if (!candidate && !alreadyDispatched) {
      const detail = `edge auto-dispatch returned no rework candidate for ${taskId}`;
      reworkFailures.push(detail);
      t.diagnostic(`修前复现 rework 边缘派工：${detail}`);
    }
    const candidateAgentId =
      candidate?.payload.agentId ??
      (alreadyDispatched?.type === "runtime_dispatch_requested" ? alreadyDispatched.payload.agentId : undefined);
    if (candidateAgentId !== undefined && candidateAgentId !== selectedAgentId) {
      const detail = `requested ${selectedAgentId}, edge candidate selected ${String(candidateAgentId)}`;
      reworkFailures.push(detail);
      t.diagnostic(`修前复现 rework --agent：${detail}`);
    }
    // `edge.command({ kind: "task-rework" })` already triggers `edge.host`'s own background
    // `autoDispatchLoop` via `forwarded:task-rework`. Launching a second concurrent loop against
    // `edge.host.spawnRuntime` races on `ModelSlotQueue` (`SLOT_DUPLICATE`) and can cause the loser's
    // `releaseFailedTaskClaim` to release the center task lease out from under the live worker.
    // Wait directly for `edge.host`'s own auto-dispatch to record the center dispatch and launch.
    const expectedIdentity = candidate ? runtimeDispatchIdentity("lease-repo", candidate.dispatchKey) : null;
    let dispatchedEvent: ReturnType<typeof findReworkDispatchEvent>;
    if (candidate || alreadyDispatched) {
      await waitForDurableCondition(() => {
        const event = findReworkDispatchEvent();
        if (!event || event.type !== "runtime_dispatch_requested") return false;
        if (expectedIdentity && event.payload.dispatchId !== expectedIdentity.dispatchId) return false;
        if (!launches.some((launch) => launch.dispatchId === event.payload.dispatchId)) return false;
        dispatchedEvent = event;
        return true;
      });
    }
    const dispatchedAgentId =
      dispatchedEvent?.type === "runtime_dispatch_requested" ? dispatchedEvent.payload.agentId : candidateAgentId;
    if (dispatchedAgentId !== undefined && dispatchedAgentId !== selectedAgentId) {
      const detail = `requested ${selectedAgentId}, edge auto-dispatch selected ${String(dispatchedAgentId)}`;
      if (!reworkFailures.some((failure) => failure.startsWith("requested "))) reworkFailures.push(detail);
      t.diagnostic(`修前复现 rework --agent：${detail}`);
    }
    if (dispatchedEvent?.type === "runtime_dispatch_requested" && dispatchedAgentId === selectedAgentId)
      t.diagnostic(`rework runtime dispatched on edge with agentId=${selectedAgentId}`);
    const spawned =
        dispatchedEvent?.type === "runtime_dispatch_requested"
          ? {
              outcome: "applied",
              dispatchId: dispatchedEvent.payload.dispatchId,
              runtimeSessionId: dispatchedEvent.payload.runtimeSessionId,
            }
          : null,
      returnedExecutionId =
        candidate?.executionId ??
        (dispatchedEvent?.type === "runtime_dispatch_requested" ? (dispatchedEvent.payload.executionId ?? null) : null);
    assert.deepEqual(reworkFailures, [], "remote-edge reason, selected worker, and task-id steer must all work");
    assert.ok(spawned && returnedExecutionId);
    await waitForDurableCondition(() => launches.some((launch) => launch.dispatchId === spawned.dispatchId));
    const launchCount = launches.length;
    await assert.rejects(
      edge.host.spawnRuntime(
        "lease-repo",
        {
          agentId: "edge-review-forward-worker",
          taskId,
          prompt: "This duplicate rework worker must not launch.",
          dispatchKey: "edge-review-forward-duplicate-worker",
        },
        localAuthFixture(),
      ),
      { code: "runtime_task_writer_conflict", message: new RegExp(String(spawned.runtimeSessionId), "u") },
    );
    assert.equal(launches.length, launchCount);
    assert.ok(
      launches.some((launch) => launch.dispatchId === spawned.dispatchId),
      JSON.stringify(launches),
    );
    const workerCredential = launches.find((launch) => launch.dispatchId === spawned.dispatchId)?.env
      .HARNESS_EXECUTION_CREDENTIAL;
    assert.ok(workerCredential, "the rework worker must receive an execution credential");
    const workerPrincipal = readRuntimeExecutionPrincipal(edge.edgeRoot, workerCredential),
      secondExecution = workerPrincipal?.executionId;
    assert.equal(workerPrincipal?.taskId, taskId);
    assert.ok(secondExecution, "the dispatched runtime identity names the current rework execution");
    // Queue while the rework task is still active. Submitting below freezes it in
    // review, where queued task-inbox instructions are intentionally refused.
    let taskSteer: Record<string, unknown> | null;
    try {
      taskSteer = await edge.command({
        kind: "runtime-steer",
        taskId,
        mode: "queue",
        prompt: "Queue a follow-up on the rework task inbox.",
      });
    } catch (error) {
      taskSteer = null;
      const detail = error instanceof Error ? error.message : String(error);
      reworkFailures.push(`task-id queue steer was rejected: ${detail}`);
      t.diagnostic(`修前复现 runtime steer task id：${detail}`);
    }
    if (taskSteer) {
      if (taskSteer.outcome === "queued") {
        assert.equal(taskSteer.taskId, taskId);
        assert.equal(taskSteer.mode, "queue");
        assert.equal(taskSteer.status, "accepted_durable");
        t.diagnostic(`task-id queue steer accepted with outcome=${String(taskSteer.outcome)}`);
      } else {
        const detail = String(taskSteer.rejectionExplanation ?? JSON.stringify(taskSteer));
        reworkFailures.push(`task-id queue steer was rejected: ${detail}`);
        t.diagnostic(`修前复现 runtime steer task id：${detail}`);
      }
    }
    assert.deepEqual(reworkFailures, [], "remote-edge reason, selected worker, and task-id steer must all work");
    // Select the intended reviewer before submit can automatically claim its review seat.
    const edgeReviewer = await f.host.run(
      "lease-repo",
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "edge-review-forward-reviewer",
          name: "Edge review forward reviewer",
          instructions: "Review the submitted edge cut.",
          runtimes: [{ type: "codex", model: "gpt-5.6-sol" }],
          role: "reviewer",
        },
      },
      localAuthFixture(),
    );
    assert.equal(edgeReviewer.outcome, "applied", JSON.stringify(edgeReviewer));
    const reviewerDefault = await f.host.run(
      "lease-repo",
      { kind: "settings-update", roles: { defaultReviewer: "edge-review-forward-reviewer" } },
      localAuthFixture(),
    );
    assert.equal(reviewerDefault.outcome, "applied", JSON.stringify(reviewerDefault));
    await syncEdgeReplica();
    const secondSubmit = await edge.command(
      { kind: "task-submit", taskId, executionId: String(secondExecution) },
      workerCredential,
    );
    assert.equal(secondSubmit.outcome, "applied", JSON.stringify(secondSubmit));
    await syncEdgeReplica();
    const operatorSession = await edge.host.spawnRuntime(
        "lease-repo",
        {
          agentId: "edge-review-forward-operator",
          prompt: "Operator session for dispatch-review authorization.",
          dispatchKey: "edge-review-forward-operator-session",
        },
        localAuthFixture(),
      ),
      operatorSessionLaunch = launches.find((launch) => launch.dispatchId === operatorSession.dispatchId),
      operatorCredential = operatorSessionLaunch?.env.HARNESS_EXECUTION_CREDENTIAL;
    assert.equal(operatorSession.outcome, "applied", JSON.stringify(operatorSession));
    assert.ok(operatorCredential, "the logged-in operator session must retain its scoped credential");
    assert.equal(
      readRuntimeExecutionPrincipal(edge.edgeRoot, operatorCredential)?.role,
      "session",
      "the CEO request must not borrow the rework worker's implementation credential",
    );
    const operatorRpc = edge.createRpc();
    t.after(() => operatorRpc.close());
    const hello = await operatorRpc.handle({
      jsonrpc: "2.0",
      id: 30,
      method: "protocol.hello",
      params: {
        protocolVersion: currentDaemonProtocolVersion,
        buildCommit: daemonBuildStamp().commit,
        executionCredential: operatorCredential,
      },
    });
    assert.ok(hello && !Array.isArray(hello) && "result" in hello, JSON.stringify(hello));
    const manualResponse = await operatorRpc.handle({
      jsonrpc: "2.0",
      id: 31,
      method: "repo.task.run",
      params: {
        repo: { repoId: "lease-repo" },
        payload: {
          action: {
            kind: "task-dispatch-review",
            taskIds: [taskId],
            agentId: "edge-review-forward-reviewer",
          },
        },
      },
    });
    assert.ok(
      manualResponse && !Array.isArray(manualResponse) && "result" in manualResponse,
      JSON.stringify(manualResponse),
    );
    const manual = manualResponse.result as Record<string, unknown>;
    assert.ok(
      manual.outcome === "pending" ||
        (manual.outcome === "applied" &&
          (manual.dispatches as { readonly taskId: string; readonly outcome: string }[] | undefined)?.some(
            (step) => step.taskId === taskId && step.outcome === "already_dispatched",
          )),
      JSON.stringify(manual),
    );
    assert.equal(
      (manual.authorizationDecision as Record<string, unknown> | undefined)?.outcome,
      "allowed",
      JSON.stringify(manual),
    );
    const taskState = await f.host.run("lease-repo", { kind: "task-show", taskId }, localAuthFixture()),
      taskSnapshot = JSON.parse(String(taskState.evidence)) as {
        readonly task?: {
          readonly reviewDispatchIntent?: { readonly executionId?: string };
        };
      };
    assert.equal(taskState.outcome, "applied", JSON.stringify(taskState));
    assert.ok(
      taskSnapshot.task?.reviewDispatchIntent?.executionId === secondExecution ||
        (taskSnapshot.task?.reviewDispatchIntent == null &&
          makeTaskEventReader({ repoId: "lease-repo", rootDir: f.repo })
            .read()
            .events.some(
              (event) =>
                event.type === "runtime_dispatch_requested" &&
                event.payload.taskId === taskId &&
                event.payload.executionId === secondExecution &&
                event.payload.role === "reviewer",
            )),
      JSON.stringify(taskSnapshot),
    );
  },
);

test(
  "staged runtime result claims survive overlapping retry re-finish and descriptor key order while rejecting unauthorized nodes with claim_not_owned",
  { timeout: 120_000 },
  async (t) => {
    let holdVerifyHuman: {
      readonly entered: () => void;
      readonly release: () => void;
      readonly wait: Promise<void>;
    } | null = null;
    let verifyHumanHookActive = false;
    const f = await fleetNodeClaimFixture(t, undefined, async (authContext) => {
      if (verifyHumanHookActive && holdVerifyHuman) {
        verifyHumanHookActive = false;
        holdVerifyHuman.entered();
        await holdVerifyHuman.wait;
      }
      return f.owners.verifyHuman(authContext);
    });
    await f.center.close();

    let ingressEntered!: () => void;
    let releaseIngress!: () => void;
    const ingressPaused = new Promise<void>((resolve) => {
      ingressEntered = resolve;
    });
    const ingressGate = new Promise<void>((resolve) => {
      releaseIngress = resolve;
    });
    let pauseFirstRuntimeDispatch = false;

    const wrappedHost: typeof f.host = {
      ...f.host,
      runtimeIngress: async (repoId, action, auth) => {
        if (pauseFirstRuntimeDispatch && action.kind === "event" && action.type === "runtime_dispatch_requested") {
          pauseFirstRuntimeDispatch = false;
          ingressEntered();
          await ingressGate;
        }
        return f.host.runtimeIngress(repoId, action, auth);
      },
    };
    const center = await f.openCenter(wrappedHost);
    const openNodePeer = async (nodeId: string) => {
      const base = f.peer(nodeId);
      const peer = await openPeer({
        port: center.port,
        ca: base.ca,
        servername: base.servername,
        nodeId: base.nodeId,
        credential: base.credential,
        readAccessToken: base.readAccessToken,
        timeoutMs: 15_000,
      });
      t.after(() => peer.close());
      return peer;
    };

    const makeDispatchEvent = (dispatchKey: string, suffix: string) => {
      const digest = createHash("sha256").update(`lease-repo\0${dispatchKey}`).digest("hex"),
        snapshot = { ...fixtureRuntimeDefinition, instanceId: `${fixtureRuntimeDefinition.instanceId}-${suffix}` },
        artifact = runtimeDefinitionSnapshotArtifact(snapshot);
      return {
        body: artifact.body,
        payload: {
          dispatchId: `dispatch_${digest.slice(0, 24)}`,
          runtimeSessionId: `runtime_${digest.slice(24, 48)}`,
          instanceId: snapshot.instanceId,
          installationId: snapshot.installationId,
          kindId: snapshot.kindId,
          dispatchKey,
          definitionSnapshotRef: artifact.ref,
          definitionSnapshot: snapshot,
          startedAt: "2026-11-25T00:00:00.000Z",
          attemptGroupId: `dispatch_${digest.slice(0, 24)}`,
          attemptIndex: 0,
        },
      };
    };

    const stageBytes = async (
      peer: Awaited<ReturnType<typeof openPeer>>,
      opId: string,
      body: string,
    ): Promise<{ readonly uploadId: string; readonly descriptor: FleetDescriptor }> => {
      const bytes = Buffer.from(body, "utf8"),
        content = { sha256: sha256Bytes(bytes), size: bytes.byteLength, mediaType: "text/plain; charset=utf-8" },
        ready = await peer.request({
          schema: "fleet.upload.begin/v1",
          messageId: peer.messageId(),
          opId,
          repoId: "lease-repo",
          content,
        });
      assert.equal(ready.schema, "fleet.upload.ready/v1", JSON.stringify(ready));
      if (ready.schema !== "fleet.upload.ready/v1") throw new Error("upload ready expected");
      if (ready.resumeOffset < bytes.byteLength) {
        const chunk = await peer.request({
          schema: "fleet.upload.chunk/v1",
          messageId: peer.messageId(),
          opId,
          uploadId: ready.uploadId,
          offset: ready.resumeOffset,
          dataBase64: bytes.subarray(ready.resumeOffset).toString("base64"),
        });
        assert.equal(chunk.schema, "fleet.upload.ready/v1", JSON.stringify(chunk));
      }
      const finished = await peer.request({
        schema: "fleet.upload.finish/v1",
        messageId: peer.messageId(),
        opId,
        uploadId: ready.uploadId,
      });
      assert.equal(finished.schema, "fleet.upload.result/v1", JSON.stringify(finished));
      if (finished.schema !== "fleet.upload.result/v1") throw new Error("upload result expected");
      return { uploadId: ready.uploadId, descriptor: finished.descriptor };
    };

    const nodeOne = await openNodePeer("node-one");
    const nodeOneRetry = await openNodePeer("node-one");
    const nodeTwo = await openNodePeer("node-two");
    const meta = await nodeOne.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: nodeOne.messageId(),
      repoId: "lease-repo",
    });
    assert.equal(meta.schema, "fleet.repo.metadata.result/v1", JSON.stringify(meta));
    if (meta.schema !== "fleet.repo.metadata.result/v1") throw new Error("metadata expected");

    // Scenario A: Attempt 1 is paused inside runtimeIngress while Attempt 2 (same opId) re-finishes
    // the staged claim ("already_staged"). Attempt 1 must not discard the re-issued claim before
    // Attempt 2 presents it — even if descriptor JSON keys arrive in a different order.
    const { body: overlapBody, payload: overlapPayload } = makeDispatchEvent("claim-race-overlap-key", "overlap");
    const overlapOpId = "op-runtime-overlap-retry";
    const { uploadId: overlapUploadId, descriptor: overlapDescriptor } = await stageBytes(
      nodeOne,
      overlapOpId,
      overlapBody,
    );
    pauseFirstRuntimeDispatch = true;
    const firstEventPromise = nodeOne.request({
      schema: "fleet.runtime.event/v1",
      messageId: nodeOne.messageId(),
      writerEpoch: meta.writerEpoch,
      repoId: "lease-repo",
      opId: overlapOpId,
      eventType: "runtime_dispatch_requested",
      payload: overlapPayload,
      result: overlapDescriptor,
      dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
    });
    await ingressPaused;
    const reissued = await stageBytes(nodeOneRetry, overlapOpId, overlapBody);
    assert.equal(reissued.uploadId, overlapUploadId);
    releaseIngress();
    const firstEventResult = await firstEventPromise;
    assert.equal(firstEventResult.schema, "fleet.runtime.event.result/v1", JSON.stringify(firstEventResult));

    // Reorder JSON property insertion order to prove structural (key-order-independent) ownership lookup.
    const reorderedDescriptor: FleetDescriptor = {
      sha256: reissued.descriptor.sha256,
      size: reissued.descriptor.size,
      mediaType: reissued.descriptor.mediaType,
      ref: reissued.descriptor.ref,
    };
    const retryEventResult = await nodeOneRetry.request({
      schema: "fleet.runtime.event/v1",
      messageId: nodeOneRetry.messageId(),
      writerEpoch: meta.writerEpoch,
      repoId: "lease-repo",
      opId: overlapOpId,
      eventType: "runtime_dispatch_requested",
      payload: overlapPayload,
      result: reorderedDescriptor,
      dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
    });
    assert.equal(retryEventResult.schema, "fleet.runtime.event.result/v1", JSON.stringify(retryEventResult));
    const overlapClaimFile = path.join(resolveHarnessLayout(f.repo).localRoot, "doc-sync-claims", overlapUploadId);
    assert.equal(existsSync(overlapClaimFile), false, "claim file must be discarded once the latest holder completes");

    // Scenario B: A concurrent finish paused across await readerAuth must not return a stale
    // already_staged descriptor after another request consumes and deletes the claim.
    const { body: staleBody, payload: stalePayload } = makeDispatchEvent("claim-race-stale-finish-key", "stale");
    const staleOpId = "op-runtime-stale-finish";
    const { uploadId: staleUploadId, descriptor: staleDescriptor } = await stageBytes(nodeOne, staleOpId, staleBody);
    let finishAuthEntered!: () => void;
    let releaseFinishAuth!: () => void;
    const finishAuthPaused = new Promise<void>((resolve) => {
      finishAuthEntered = resolve;
    });
    holdVerifyHuman = {
      entered: finishAuthEntered,
      release: () => releaseFinishAuth(),
      wait: new Promise<void>((resolve) => {
        releaseFinishAuth = resolve;
      }),
    };
    verifyHumanHookActive = true;
    const racingFinishPromise = nodeOneRetry
      .request({
        schema: "fleet.upload.finish/v1",
        messageId: nodeOneRetry.messageId(),
        opId: staleOpId,
        uploadId: staleUploadId,
      })
      .then(
        (frame) => ({ ok: true as const, frame }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    await finishAuthPaused;
    const consumeResult = await nodeOne.request({
      schema: "fleet.runtime.event/v1",
      messageId: nodeOne.messageId(),
      writerEpoch: meta.writerEpoch,
      repoId: "lease-repo",
      opId: staleOpId,
      eventType: "runtime_dispatch_requested",
      payload: stalePayload,
      result: staleDescriptor,
      dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
    });
    assert.equal(consumeResult.schema, "fleet.runtime.event.result/v1", JSON.stringify(consumeResult));
    holdVerifyHuman.release();
    const racingFinishOutcome = await racingFinishPromise;
    assert.equal(
      racingFinishOutcome.ok,
      false,
      `stale finish must not issue a deleted descriptor: ${JSON.stringify(racingFinishOutcome)}`,
    );
    if (!racingFinishOutcome.ok) {
      const fault = racingFinishOutcome.error as { code?: unknown; retryable?: unknown };
      assert.equal(fault.code, "upload_unknown");
      assert.equal(fault.retryable, true, "racing finish against consumed upload must be retryable");
    }

    // Scenario C (Negative ownership control): node-two presenting node-one's live staged
    // descriptor must be strictly rejected with non-retryable claim_not_owned, leaving node-one's
    // claim intact.
    const { body: ownedBody, payload: ownedPayload } = makeDispatchEvent("claim-race-ownership-control-key", "owner");
    const ownedOpId = "op-runtime-ownership-control";
    const { descriptor: nodeOneDescriptor } = await stageBytes(nodeOne, ownedOpId, ownedBody);
    await assert.rejects(
      nodeTwo.request({
        schema: "fleet.runtime.event/v1",
        messageId: nodeTwo.messageId(),
        writerEpoch: meta.writerEpoch,
        repoId: "lease-repo",
        opId: "op-node-two-hijack",
        eventType: "runtime_dispatch_requested",
        payload: ownedPayload,
        result: nodeOneDescriptor,
        dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
      }),
      (error: unknown) => {
        const fault = error as { code?: unknown; retryable?: unknown; message?: unknown };
        assert.equal(fault.code, "claim_not_owned", String(fault.message));
        assert.equal(fault.retryable, false, "unauthorized-node claim_not_owned must never be retryable");
        return true;
      },
    );
    const ownerAccepted = await nodeOne.request({
      schema: "fleet.runtime.event/v1",
      messageId: nodeOne.messageId(),
      writerEpoch: meta.writerEpoch,
      repoId: "lease-repo",
      opId: ownedOpId,
      eventType: "runtime_dispatch_requested",
      payload: ownedPayload,
      result: nodeOneDescriptor,
      dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
    });
    assert.equal(ownerAccepted.schema, "fleet.runtime.event.result/v1", JSON.stringify(ownerAccepted));
  },
);

test(
  "forward returns Git divergence diagnostics for accepted submit and manual review receipts",
  { timeout: 120_000 },
  async (t) => {
    const probeRoot = mkdtempSync(path.join(tmpdir(), "ha-review-readiness-probe-"));
    const installation = {
      installationId: scheduleRuntimeDefinition.installationId,
      kindId: scheduleRuntimeDefinition.kindId,
      executablePath: probeSuccessExecutable(probeRoot),
      version: "1.0.0",
      observedAt: "2026-11-07T00:00:00.000Z",
    };
    let origin = "",
      branch = "main";
    const f = await fleetNodeClaimFixture(
        t,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        {
          runtimeDiscover: () => [installation],
        },
        async (repo) => {
          origin = path.join(path.dirname(repo), "origin.git");
          branch = git(repo, "symbolic-ref", "--short", "HEAD");
          git(repo, "init", "--bare", "-q", `--initial-branch=${branch}`, origin);
          git(repo, "remote", "add", "origin", origin);
          git(repo, "push", "-qu", "origin", branch);
          git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
        },
      ),
      repoId = "lease-repo",
      taskId = "task-forward-review-readiness",
      executionId = "execution-forward-review-readiness";
    f.track(() => removeTempRepository(probeRoot));
    await registerFixtureRuntimeInstance(f.host, repoId, localAuthFixture(), {
      instanceId: scheduleRuntimeDefinition.instanceId,
      name: "Forward review runtime",
      kindId: scheduleRuntimeDefinition.kindId,
      installationId: scheduleRuntimeDefinition.installationId,
      providerId: scheduleRuntimeDefinition.providerId,
      models: [scheduleRuntimeDefinition.model],
      authMode: scheduleRuntimeDefinition.authMode,
    });
    const installed = await f.host.run(
      repoId,
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "closeout-reviewer",
          name: "Forward reviewer",
          instructions: "Review the forwarded cut.",
          role: "reviewer",
          runtimes: [{ type: "codex", model: scheduleRuntimeDefinition.model }],
        },
      },
      localAuthFixture(),
    );
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    const created = await f.command("node-one", {
      kind: "task-create",
      taskId,
      title: "Forward review readiness",
      presetId: "docs-task",
    });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const packagePath = String(
      (created.receipt as Record<string, unknown> | undefined)?.packagePath ?? created.packagePath,
    );
    // Readiness is independent of carrying edited documents: accept the closeout on the center first.
    mkdirSync(path.join(f.repo, "harness", packagePath), { recursive: true });
    writeFileSync(
      path.join(f.repo, "harness", packagePath, "closeout.md"),
      "## Summary\nForwarded delivery.\n## Verification\nReal Git readiness.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nFleet receipts.\n",
    );
    f.owners.signIn(f.userRoot, "node-one");
    const documents = await f.host.run(
      repoId,
      { kind: "doc-submit", paths: [`${packagePath}/closeout.md`] },
      localAuthFixture(),
    );
    assert.equal(documents.outcome, "applied", JSON.stringify(documents));
    assert.equal((await f.command("node-one", { kind: "task-start", taskId, executionId })).outcome, "applied");
    // Open the edge host without attaching this repo, so it cannot auto-dispatch.
    // A standalone replica below supplies normal write visibility for forward().
    const edge = await fleetEdgeHostFixture(t, f, {
      name: "forward-readiness",
      registerBeforeOpen: false,
      beforeOpen: (root) => {
        git(root, "remote", "add", "origin", origin);
        git(root, "fetch", "-q", "origin");
        git(root, "checkout", "-B", branch, `origin/${branch}`);
        git(root, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
      },
    });
    await catchUpReplica({ ...f.peer("node-one"), viewRoot: edge.viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
    assert.equal(applyFleetMirrorCut(edge.viewRoot, repoId, edge.edgeRoot, "pull").outcome, "applied");
    const sync = startResidentReplicaSync({
      ...f.peer("node-one"),
      viewRoot: edge.viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
    });
    f.track(() => sync.close());
    registerBootstrappedDaemonRepo({
      repoId,
      canonicalRoot: edge.edgeRoot,
      userRoot: edge.edgeUser,
      mode: "remote-edge",
      createConvenienceLinks: false,
    });
    // Registration makes the edge config visible to OIDC. Persist the fixture's center selection
    // for that binding before exercising forward() with a session service without discovery overrides.
    const edgeSession = await edge.host.manageRbac({ operation: "session", repoId }, localAuthFixture());
    assert.equal(edgeSession.authenticated, true);
    git(edge.edgeRoot, "commit", "--allow-empty", "-qm", "unpushed edge commit");
    git(f.repo, "commit", "--allow-empty", "-qm", "advance center default branch");
    git(f.repo, "push", "-q", "origin", branch);
    const oidc = createEdgeIdentitySession(edge.edgeUser, { fetch: f.owners.keycloak.fetch }),
      divergencePattern = new RegExp(`Node node-one:.*has 1 commit not present in origin/${branch}`, "u"),
      warningPattern = new RegExp(`edge_default_branch_diverged.*origin/${branch}`, "u");
    for (const action of [
      { kind: "task-submit", taskId, executionId },
      { kind: "task-dispatch-review", taskIds: [taskId] },
    ]) {
      const receipt = await forward({
        userRoot: edge.edgeUser,
        repoId,
        intent: forwardingIntentForAction("repo.task.run", action),
        auth: localAuthFixture(),
        oidc,
        runRuntime: async () => {
          throw new Error("review readiness must not launch a runtime");
        },
      });
      assert.ok(receipt);
      assert.ok(["applied", "pending", "no_changes"].includes(String(receipt.outcome)), JSON.stringify(receipt));
      const failures = receipt.reviewDispatchFailures as {
        code: string;
        message: string;
        executionId: string;
        dispatchKey: string;
      }[];
      assert.equal(failures?.length, 1, JSON.stringify(receipt));
      assert.equal(failures[0]!.executionId, executionId);
      assert.equal(failures[0]!.code, "edge_default_branch_diverged");
      assert.match(failures[0]!.message, divergencePattern);
      assert.match(String(receipt.warnings), warningPattern);
      assert.match(String(receipt.summary), /edge_default_branch_diverged/u);
      const shown = await f.host.run(repoId, { kind: "task-show", taskId }, localAuthFixture()),
        snapshot = JSON.parse(String(shown.evidence));
      assert.deepEqual(
        snapshot.task.reviewDispatchFailure,
        failures[0],
        "forward must publish its diagnostic on the center",
      );
    }
    const agenda = await f.host.read(repoId, "repo.agenda.read", { limit: 50 }, f.owners.auth({ nodeId: "node-one" }));
    assert.match(JSON.stringify(agenda), warningPattern);
  },
);

// Consolidated from fleet-review-restart-recovery.integration.test.ts
for (const persistedIdentity of fleetReviewRestartRecoveryCases.loop_1_items) {
  test(
    `edge restart recovers carried reviewer identity (${persistedIdentity})`,
    { timeout: 120_000 },
    fleetReviewRestartRecoveryCases.loop_1_case_1(persistedIdentity),
  );
}
