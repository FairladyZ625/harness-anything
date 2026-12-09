// harness-test-tier: integration
import { runtimeProcessFixture } from "./fixtures/runtime-process.ts";
import { probeSuccessExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import { type AgentDefinitionSnapshot, type IdentitySessionPort } from "@harness-anything/kernel";
import { updateDaemonRepo, writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import { forward, resolveRuntimeLocation } from "../src/daemon-host/fleet/forwarding-port.ts";
import { runtimeForwardingIntent } from "../src/daemon-host/fleet/forwarding-intent.ts";
import assert from "node:assert/strict";

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { dispatchStreamPath, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { applyFleetMirrorCut, locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import {
  createFleetEdgeRuntimeWorkQueue,
  openFleetEdgeRuntime,
  readFleetRuntimeSessionsPaged,
} from "../src/daemon-host/fleet-edge-runtime.ts";
import { runFleetEdgeTask } from "../src/daemon-host/fleet-edge-task.ts";
import { readFleetOperationalClient, readFleetRepositoryMetadataClient } from "../src/daemon-host/fleet/peer.ts";
import {
  fleetEdgeCaPath,
  fleetEdgeConfigDir,
  readFleetEdgeConfig,
  writeFleetEdgeConfig,
} from "../src/daemon-host/client/fleet-edge-config.ts";
import { waitForFleetReplicaSequence } from "../src/daemon-host/fleet/replica-sync.ts";
import {
  fleetFixture,
  git,
  initRepo,
  localAuthFixture,
  rawPeer,
  runFaultChild,
} from "./fleet-runtime-recovery.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { signOutAt } from "./keycloak.fixtures.ts";
import { readRuntimeExecutionPrincipal } from "../src/daemon-host/runtime-execution-principal-store.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { scheduleRuntimePorts, definition } from "./schedule-actions.fixtures.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { FLEET_TRANSFER_CHUNK_BYTES, FLEET_UPLOAD_MAX_BYTES } from "../src/daemon-host/fleet/command-protocol.ts";
const replicaQuota = 64 * 1024 * 1024;
test("Fleet operational replies transparently carry 1 MiB and 32 MiB results", { timeout: 120_000 }, async (t) => {
  const fixture = await fleetFixture(t, [], [], "local", undefined, undefined, false),
    sizes = [1024 * 1024, 32 * 1024 * 1024],
    response = { payload: "" },
    originalRead = fixture.host.read;
  Object.defineProperty(fixture.host, "read", {
    configurable: true,
    value: async (...args: Parameters<typeof originalRead>) =>
      args[1] === "repo.fleet.overview.read" ? response : originalRead(...args),
  });
  const center = await fixture.center();
  t.after(() => fixture.close());
  for (const size of sizes) {
    response.payload = "x".repeat(size);
    const peakBefore = process.resourceUsage().maxRSS,
      // Node reports resourceUsage().maxRSS in KiB on every supported platform.
      rssBytes = (value: number) => value * 1024;
    const result = await readFleetOperationalClient({
      hostname: "127.0.0.1",
      port: center.port,
      ca: fixture.cert,
      servername: "localhost",
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      method: "repo.fleet.overview.read",
      payload: {},
    });
    assert.deepEqual(result, { payload: response.payload });
    if (size === 32 * 1024 * 1024) {
      const peakAfter = process.resourceUsage().maxRSS,
        peakDelta = Math.max(0, rssBytes(peakAfter) - rssBytes(peakBefore));
      console.log(`fleet-32MiB-transfer: peakRssBytes=${rssBytes(peakAfter)} deltaBytes=${peakDelta}`);
      assert.ok(peakDelta <= FLEET_UPLOAD_MAX_BYTES * 8, `peak RSS delta exceeded ${FLEET_UPLOAD_MAX_BYTES * 8} bytes`);
    }
  }
});
test(
  "an over-budget inbound transfer returns resource_exhausted and drains without cutting the session",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await fleetFixture(t, [], [], "local", undefined, undefined, false),
      center = await fixture.center();
    t.after(() => fixture.close());
    const first = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret"),
      second = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret"),
      healthyNode = await rawPeer(
        fixture.track,
        center.port,
        fixture.cert,
        fixture.slowSubject.nodeId,
        "machine-secret",
      ),
      totalBytes = 40 * 1024 * 1024,
      sha256 = "a".repeat(64),
      begin = (transferId: string, correlationId: string) => ({
        schema: "fleet.transfer.begin/v1",
        messageId: transferId,
        correlationId,
        direction: "request",
        repoId: fixture.subject.repoId,
        totalBytes,
        sha256,
      });
    first.write(begin("transfer-first", "large-request-first"));
    const firstSessionStillResponsive = await first.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: "first-transfer-admitted",
      repoId: fixture.subject.repoId,
    });
    assert.equal(firstSessionStillResponsive.schema, "fleet.repo.metadata.result/v1");
    const healthyMetadata = await healthyNode.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: "other-node-during-transfer",
      repoId: fixture.subject.repoId,
    });
    assert.equal(healthyMetadata.schema, "fleet.repo.metadata.result/v1");
    second.write(begin("transfer-second", "large-request-second"));
    const refused = await second.receive();
    assert.equal(refused.schema, "fleet.error/v1");
    if (refused.schema !== "fleet.error/v1") throw new Error(JSON.stringify(refused));
    assert.equal(refused.inReplyTo, "large-request-second");
    assert.equal(refused.code, "resource_exhausted");
    assert.match(refused.message, /actualBytes=41943040/u);
    assert.match(refused.message, /used=41943040/u);
    assert.match(refused.message, /limit=67108864/u);
    assert.match(refused.message, /available=25165824/u);
    assert.match(refused.message, /recommendation=retry after an active transfer finishes/u);
    second.write({
      schema: "fleet.transfer.chunk/v1",
      messageId: "transfer-second_0",
      transferId: "transfer-second",
      sequence: 0,
      offset: 0,
      dataBase64: Buffer.alloc(FLEET_TRANSFER_CHUNK_BYTES, 0).toString("base64"),
    });
    second.write({
      schema: "fleet.transfer.end/v1",
      messageId: "transfer-second_end",
      transferId: "transfer-second",
      totalBytes,
      sha256,
    });
    const metadata = await second.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: "after-budget-denial",
      repoId: fixture.subject.repoId,
    });
    assert.equal(metadata.schema, "fleet.repo.metadata.result/v1");
    first.close();
    second.close();
    healthyNode.close();
  },
);
// A `node --test` timeout suspends the test body at its current await and never resumes it, so `try…finally`
// teardown does not run on the timeout path. Every fixture therefore owns its OS resources and every test hands
// `fixture.close` to `t.after`, which node:test does run after a timeout. Sockets and edge children are dropped
// before the centers so `server.close()` is never left waiting on a peer that outlived the test.
test("fixture teardown reclaims a still-running edge child and its TLS center", { timeout: 60_000 }, async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  const center = await fixture.center(),
    bodyFile = path.join(fixture.root, "reclaim-body");
  writeFileSync(bodyFile, "# Reclaim\n");
  const pending = runFaultChild(fixture, {
    port: center.port,
    caFile: fixture.certFile,
    servername: "localhost",
    nodeId: fixture.subject.nodeId,
    credential: "machine-secret",
    repoId: fixture.subject.repoId,
    executionId: fixture.subject.executionId,
    viewRoot: path.join(fixture.root, "reclaim-edge"),
    path: fixture.path,
    bodyFile,
    label: "reclaim",
    startDelayMs: 30_000,
  });
  const rejected = assert.rejects(pending, /fault edge exited null/u);
  await fixture.close();
  await rejected;
  await assert.rejects(
    rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret"),
    /ECONNREFUSED/u,
  );
});
test(
  "remote-edge runtime launches locally while lifecycle and worker progress settle at center",
  { timeout: 120_000 },
  async (t) => {
    // A different host process group is not evidence about this synthetic provider.
    const processGroups = new Set<number>(),
      realKill = process.kill;
    t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
      if (pid < -1 && !processGroups.has(-pid))
        throw Object.assign(new Error("unrelated process group denies access"), { code: "EPERM" });
      return realKill(pid, signal);
    });
    const fixture = await fleetFixture(t, ["tasks/task-fleet-fleet"]);
    t.after(() => fixture.close());
    const runtimeOutcomeBarrier = fixture.blockRuntimeOutcome();
    t.after(runtimeOutcomeBarrier.release);
    const center = await fixture.center(),
      edgeRoot = path.join(fixture.root, "runtime-edge"),
      edgeUserRoot = path.join(fixture.root, "runtime-edge-user"),
      viewRoot = path.join(fixture.root, "runtime-edge-view"),
      uid = process.getuid?.() ?? 0,
      localAuth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
      } as const;
    mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
    initRepo(edgeRoot);
    writeFileSync(
      path.join(edgeRoot, "harness/harness.yaml"),
      readFileSync(path.join(fixture.repo, "harness/harness.yaml")),
    );
    git(edgeRoot, "add", "harness");
    git(edgeRoot, "commit", "-qm", "edge harness");
    await catchUpReplica({
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    assert.equal(applyFleetMirrorCut(viewRoot, fixture.subject.repoId, edgeRoot, "pull").outcome, "applied");
    // The edge config makes the edge daemon own the resident replica stream, which `edgeSync` waits on.
    writeFleetEdgeConfig(edgeUserRoot, fixture.subject.repoId, {
      repoId: fixture.subject.repoId,
      host: "127.0.0.1",
      port: center.port,
      caPath: fixture.certFile,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      viewRoot,
      quotaBytes: replicaQuota,
    });
    registerDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId: fixture.subject.repoId,
      mode: "remote-edge",
      userRoot: edgeUserRoot,
      createConvenienceLinks: false,
    });
    fixture.owners.signIn(edgeUserRoot, fixture.subject.nodeId, edgeRoot);
    const runtimeDefinition: AgentDefinitionSnapshot = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "edge-codex",
        installationId: "edge-codex-installation",
        kindId: "codex",
        providerId: "openai",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      },
      alternateInstanceId = "aaa-edge-codex",
      runtimeInstallation: RuntimeInstallationWitness = {
        installationId: runtimeDefinition.installationId,
        kindId: runtimeDefinition.kindId,
        executablePath: probeSuccessExecutable(fixture.root),
        version: "1.0.0",
        observedAt: "2026-08-23T00:00:00.000Z",
      },
      alternateInstallation: RuntimeInstallationWitness = {
        ...runtimeInstallation,
        installationId: "aaa-edge-codex-installation",
      },
      unique = `edge-worker-${Date.now()}`,
      before = await fixture.host.read(fixture.subject.repoId, "repo.tasks.list", {}, fixture.auth),
      launchedInstances: string[] = [];
    let launchedEnv: NodeJS.ProcessEnv | null = null;
    const edgeHost = await openDaemonHost({
      daemonId: "fleet-runtime-edge",
      userRoot: edgeUserRoot,
      runtimeDiscover: () => [runtimeInstallation, alternateInstallation],
      runtimeLaunch: (prepared, persistence) => {
        launchedEnv = prepared.env;
        const launchIndex = launchedInstances.push(prepared.definition.instanceId) - 1,
          runtime = runtimeProcessFixture(t, persistence);
        processGroups.add(runtime.pid);
        let output: ((chunk: string) => void) | null = null,
          exit: ((code: number | null) => void) | null = null;
        return {
          ...runtime,
          onOutput: (listener) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            runtime.onExit(listener);
            exit = runtime.exit;
            if (prepared.prompt.includes("Unbound fleet session")) return;
            queueMicrotask(async () => {
              if (launchIndex === 0)
                await runFleetEdgeTask(
                  {
                    payload: {
                      host: "127.0.0.1",
                      port: center.port,
                      caPath: fixture.certFile,
                      nodeId: fixture.subject.nodeId,
                      credential: "machine-secret",
                      repoId: fixture.subject.repoId,
                      viewRoot,
                      quotaBytes: replicaQuota,
                      workspaceRoot: edgeRoot,
                      action: {
                        kind: "task-progress-append",
                        taskId: fixture.subject.taskId,
                        executionId: fixture.subject.executionId,
                        text: unique,
                        evidence: [],
                      },
                    },
                  },
                  async () => `device-token-${fixture.subject.nodeId}`,
                );
              output?.(
                `${JSON.stringify({ type: "thread.started", thread_id: "edge-provider-session" })}\n${JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", status: "completed" } })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "edge runtime done" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
              );
              exit?.(0);
            });
          },
        };
      },
    });
    fixture.track(() => edgeHost.close());
    await edgeHost.attachmentsSettled();
    await assert.rejects(
      edgeHost.spawnRuntime(
        fixture.subject.repoId,
        {
          runtimeInstanceId: runtimeDefinition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Do not accept a remote caller.",
        },
        { transportKind: "tcp" } as never,
      ),
      { code: "local_transport_required" },
    );
    for (const [instanceId, name] of [
      [runtimeDefinition.instanceId, "Edge Codex"],
      [alternateInstanceId, "Alternate Codex"],
    ])
      await registerFixtureRuntimeInstance(
        edgeHost,
        fixture.subject.repoId,
        localAuth,
        {
          instanceId,
          name,
          kindId: runtimeDefinition.kindId,
          installationId:
            instanceId === runtimeDefinition.instanceId
              ? runtimeDefinition.installationId
              : alternateInstallation.installationId,
          providerId: runtimeDefinition.providerId,
          models: [runtimeDefinition.model],
          codex: { reasoningEffort: runtimeDefinition.reasoningEffort },
          authMode: runtimeDefinition.authMode,
        },
        { allowHost: fixture.host },
      );
    // The center-side allowlist change reaches the edge through its replica before the spawn reads it.
    await catchUpReplica({
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    const receipt = await edgeHost.spawnRuntime(
      fixture.subject.repoId,
      {
        runtimeInstanceId: runtimeDefinition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Append one progress checkpoint.",
        taskId: fixture.subject.taskId,
        dispatchKey: "remote-edge-runtime",
      },
      localAuth,
    );
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(launchedEnv?.HARNESS_DAEMON_USER_ROOT, edgeUserRoot);
    assert.equal(launchedEnv?.HARNESS_DAEMON_ID, "fleet-runtime-edge");
    assert.equal(launchedEnv?.HARNESS_DAEMON_REPO_ID, fixture.subject.repoId);
    assert.ok(launchedEnv?.HARNESS_EXECUTION_CREDENTIAL, "edge task worker requires its dispatch credential");
    assert.deepEqual(readDispatchStream(edgeRoot, String(receipt.dispatchId))?.header.binding?.source, {
      kind: "node",
      nodeId: fixture.subject.nodeId,
    });
    await runtimeOutcomeBarrier.started;
    const settlingEvents = makeTaskEventReader({ repoId: fixture.subject.repoId, rootDir: fixture.repo })
      .read()
      .events.filter(
        (event) =>
          (event.type === "runtime_session_exited" || event.type === "runtime_session_outcome_observed") &&
          event.payload.runtimeSessionId === receipt.runtimeSessionId,
      );
    assert.deepEqual(
      settlingEvents.map(({ type }) => type),
      ["runtime_session_exited"],
      "stop proof must be accepted before the center can release the lease and publish outcome",
    );
    assert.equal(
      makeTaskEventReader({ repoId: fixture.subject.repoId, rootDir: fixture.repo })
        .read()
        .events.filter((event) => event.type === "lease_released" && event.taskId === fixture.subject.taskId).length,
      0,
      "the pending settlement retains its lease",
    );
    runtimeOutcomeBarrier.release();
    const waitForOutcome = async (runtimeSessionId: unknown) => {
      await fixture.host.awaitRuntimeSessions(
        fixture.subject.repoId,
        { runtimeSessionIds: [String(runtimeSessionId)] },
        { ...fixture.auth, connectionSignal: t.signal },
      );
      return fixture.host.read(
        fixture.subject.repoId,
        "repo.agentRuntime.sessions.read",
        { runtimeSessionId },
        fixture.auth,
      );
    };
    // The mocked repo-root worker makes no delivery the edge could witness, so its settlement
    // stays stopped; a zero exit plus a result reference does not imply delivery.
    assert.equal(
      (await waitForOutcome(receipt.runtimeSessionId))?.session.activity.outcome,
      "stopped",
      JSON.stringify(fixture.runtimeArchiveReceipts),
    );
    assert.equal(fixture.runtimeArchiveReceipts[0]?.outcome, "applied", JSON.stringify(fixture.runtimeArchiveReceipts));
    const settledEvents = makeTaskEventReader({ repoId: fixture.subject.repoId, rootDir: fixture.repo }).read().events,
      leaseReleaseIndex = settledEvents.findIndex(
        (event) => event.type === "lease_released" && event.taskId === fixture.subject.taskId,
      ),
      runtimeExitIndex = settledEvents.findIndex(
        (event) =>
          event.type === "runtime_session_exited" && event.payload.runtimeSessionId === receipt.runtimeSessionId,
      ),
      runtimeOutcomeIndex = settledEvents.findIndex(
        (event) =>
          event.type === "runtime_session_outcome_observed" &&
          event.payload.runtimeSessionId === receipt.runtimeSessionId,
      );
    assert.ok(
      runtimeExitIndex >= 0 && runtimeExitIndex < leaseReleaseIndex && leaseReleaseIndex < runtimeOutcomeIndex,
      "accepted stop proof must precede center lease release and canonical outcome",
    );
    assert.deepEqual(
      settledEvents
        .filter(
          (event) =>
            (event.type === "runtime_session_exited" || event.type === "runtime_session_outcome_observed") &&
            event.payload.runtimeSessionId === receipt.runtimeSessionId,
        )
        .map((event) => event.actor.executor),
      [
        { kind: "agent", id: `runtime-session:${receipt.runtimeSessionId}` },
        { kind: "agent", id: `runtime-session:${receipt.runtimeSessionId}` },
      ],
      "the center must bind terminal edge writes to their node-owned RuntimeSession",
    );
    const after = await fixture.host.read(fixture.subject.repoId, "repo.tasks.list", {}, fixture.auth);
    assert.ok(after.sourceRevision > before.sourceRevision);
    const cancelled = await edgeHost.cancelRuntime(
      fixture.subject.repoId,
      { runtimeSessionId: String(receipt.runtimeSessionId) },
      localAuth,
    );
    assert.equal(cancelled.detail, "already-exited", JSON.stringify(cancelled));
    await assert.rejects(
      edgeHost.handoffRuntime(
        fixture.subject.repoId,
        { operation: "export", dispatchId: String(receipt.dispatchId) },
        localAuth,
      ),
      { code: "runtime_handoff_ineligible" },
    );
    await t.test("provider resume recovers when the center loses the outcome publication", async () => {
      // A retained provider session does not retain the terminal attempt's released task lease;
      // dispatch itself must rejoin the still-active execution through the center.
      const executionStarts = () =>
        makeTaskEventReader({ repoId: fixture.subject.repoId, rootDir: fixture.repo })
          .read()
          .events.filter((event) => event.type === "execution_started" && event.taskId === fixture.subject.taskId)
          .length;
      const startsBeforeResume = executionStarts(),
        outcomeFailure = fixture.failNextRuntimeOutcome();
      let reportQueueFailure!: () => void;
      const queueFailure = new Promise<void>((resolve) => {
        reportQueueFailure = resolve;
      });
      const originalError = console.error;
      const errorProbe = t.mock.method(console, "error", (...args: unknown[]) => {
        originalError(...args);
        if (String(args[0]).includes("[fleet-edge-runtime] Pending runtime work failed:")) reportQueueFailure();
      });
      const resumed = await edgeHost.fleet.edgeRuntime(
        {
          host: "127.0.0.1",
          port: center.port,
          caPath: fixture.certFile,
          nodeId: fixture.subject.nodeId,
          credential: "machine-secret",
          repoId: fixture.subject.repoId,
          viewRoot,
          quotaBytes: replicaQuota,
          workspaceRoot: edgeRoot,
          method: "repo.agentRuntime.spawn",
          action: {
            dispatchId: receipt.dispatchId,
            cwd: { scope: "repo-root" },
            prompt: "Resume on the original runtime instance.",
            taskId: fixture.subject.taskId,
            dispatchKey: "remote-edge-runtime-resume",
          },
        },
        localAuth,
      );
      assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
      assert.equal(typeof resumed.runtimeSessionId, "string", JSON.stringify(resumed));
      assert.equal(
        executionStarts(),
        startsBeforeResume + 1,
        "edge dispatch reconnects its released lease through center task-start",
      );
      await outcomeFailure;
      await queueFailure;
      errorProbe.mock.restore();
      const archiveCount = fixture.runtimeArchiveReceipts.length;
      const persistedTerminal = readDispatchStream(edgeRoot, String(resumed.dispatchId))?.terminalOutcome;
      assert.equal(persistedTerminal?.payload.outcome, "stopped", JSON.stringify(persistedTerminal));
      const partial = makeTaskEventReader({ repoId: fixture.subject.repoId, rootDir: fixture.repo })
        .read()
        .events.filter(
          (event) =>
            (event.type === "runtime_session_exited" || event.type === "runtime_session_outcome_observed") &&
            event.payload.runtimeSessionId === resumed.runtimeSessionId,
        );
      assert.deepEqual(
        partial.map((event) => event.type),
        ["runtime_session_exited"],
      );
      const partialSession = await fixture.host.read(
        fixture.subject.repoId,
        "repo.agentRuntime.sessions.read",
        { runtimeSessionId: resumed.runtimeSessionId },
        fixture.auth,
      );
      assert.deepEqual(
        {
          liveness: partialSession.session.liveness,
          outcome: partialSession.session.activity.outcome,
          lease: partialSession.session.associations.find((item) => item.taskId === fixture.subject.taskId)?.lease
            ?.phase,
        },
        { liveness: "exited", outcome: null, lease: "held" },
        "the accepted exit stays authoritative while a rejected outcome retains the lease",
      );

      // Public queries require a repository principal and cannot drive recovery writes.
      signOutAt(edgeUserRoot);
      await assert.rejects(
        edgeHost.read(fixture.subject.repoId, "repo.agentRuntime.overview", { limit: 1 }, localAuth),
        { code: "authentication_required" },
      );
      // dec_F01770FD0DCF72683B7C4C7A47: recovery requires the device owner to sign in again.
      fixture.owners.signIn(edgeUserRoot, fixture.subject.nodeId, edgeRoot);
      const sync = await edgeHost.fleet.edgeSync(
        {
          host: "127.0.0.1",
          port: center.port,
          caPath: fixture.certFile,
          nodeId: fixture.subject.nodeId,
          credential: "machine-secret",
          repoId: fixture.subject.repoId,
          viewRoot,
          quotaBytes: replicaQuota,
          workspaceRoot: edgeRoot,
        },
        localAuth,
      );
      assert.equal(sync.outcome, "applied", JSON.stringify(sync));
      const recoveredSession = await waitForOutcome(resumed.runtimeSessionId);
      assert.deepEqual(
        {
          liveness: recoveredSession?.session.liveness,
          outcome: recoveredSession?.session.activity.outcome,
        },
        // The recovered verdict is the settled stopped: no delivery was witnessed on the edge,
        // and recovery restores the published outcome rather than restating success.
        { liveness: "exited", outcome: "stopped" },
        "edge sync with the device session recovers the outcome after the center accepted exited",
      );
      assert.equal(
        fixture.runtimeArchiveReceipts.length,
        archiveCount,
        "recovery must not rearchive a settled dispatch",
      );
      assert.deepEqual(readDispatchStream(edgeRoot, String(resumed.dispatchId))?.terminalOutcome, persistedTerminal);
      assert.match(String(recoveredSession?.session.activity.resultRef), /^artifact:runtime-result\/sha256\//u);
      assert.equal(
        recoveredSession?.session.associations.find((item) => item.taskId === fixture.subject.taskId)?.lease?.phase,
        "released",
      );
      const settled = makeTaskEventReader({ repoId: fixture.subject.repoId, rootDir: fixture.repo })
        .read()
        .events.filter(
          (event) =>
            (event.type === "runtime_session_exited" || event.type === "runtime_session_outcome_observed") &&
            event.payload.runtimeSessionId === resumed.runtimeSessionId,
        );
      assert.deepEqual(
        settled.map((event) => event.type),
        ["runtime_session_exited", "runtime_session_outcome_observed"],
        "retrying an applied exited op must not duplicate terminal events",
      );
      assert.equal(launchedInstances.at(-1), runtimeDefinition.instanceId);
    });
    await t.test("another node cannot replay terminal events for this runtime session", async () => {
      const foreignSubject = {
          ...fixture.subject,
          nodeId: "node-two",
          viewId: "node-two_task-fleet",
        },
        events = makeTaskEventReader({ repoId: fixture.subject.repoId, rootDir: fixture.repo })
          .read()
          .events.filter(
            (event) =>
              (event.type === "runtime_session_exited" || event.type === "runtime_session_outcome_observed") &&
              event.payload.runtimeSessionId === receipt.runtimeSessionId,
          );
      assert.equal(events.length, 2);
      for (const event of events) {
        await assert.rejects(
          fixture.host.runtimeIngress(
            fixture.subject.repoId,
            { kind: "event", type: event.type, payload: event.payload, opId: event.opId },
            fixture.owners.auth(foreignSubject),
          ),
          { code: "execution_credential_rejected" },
        );
      }
    });
    await catchUpReplica({
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    applyFleetMirrorCut(viewRoot, fixture.subject.repoId, edgeRoot, "pull");
    const mirrored = locateFleetMirrorView(viewRoot, fixture.subject.repoId);
    assert.ok(mirrored);
    assert.equal(
      (
        readFileSync(path.join(edgeRoot, "harness/tasks/task-fleet-fleet/progress.md"), "utf8").match(
          new RegExp(unique, "gu"),
        ) ?? []
      ).length,
      1,
    );
    assert.equal(existsSync(dispatchStreamPath(edgeRoot, receipt.dispatchId)), true);
    assert.equal(existsSync(dispatchStreamPath(fixture.repo, receipt.dispatchId)), false);
    assert.equal(
      readFileSync(
        path.join(edgeRoot, "harness/tasks/task-fleet-fleet/artifacts/reports", `${receipt.dispatchId}.md`),
        "utf8",
      ).includes("edge runtime done"),
      true,
      "the accepted center archive must be recoverable through the edge mirror",
    );
    await t.test(
      "an unbound edge session receives its center-issued principal and writes only through the center",
      async () => {
        const unbound = await edgeHost.fleet.edgeRuntime(
          {
            host: "127.0.0.1",
            port: center.port,
            caPath: fixture.certFile,
            nodeId: fixture.subject.nodeId,
            credential: "machine-secret",
            repoId: fixture.subject.repoId,
            viewRoot,
            quotaBytes: replicaQuota,
            workspaceRoot: edgeRoot,
            method: "repo.agentRuntime.spawn",
            action: {
              runtimeInstanceId: runtimeDefinition.instanceId,
              cwd: { scope: "repo-root" },
              taskId: null,
              prompt: "Unbound fleet session",
              dispatchKey: "unbound-fleet-session",
            },
          },
          localAuth,
        );
        assert.equal(unbound.outcome, "applied", JSON.stringify(unbound));
        assert.equal(launchedEnv?.HARNESS_DAEMON_USER_ROOT, edgeUserRoot);
        assert.equal(launchedEnv?.HARNESS_DAEMON_ID, "fleet-runtime-edge");
        assert.equal(launchedEnv?.HARNESS_DAEMON_REPO_ID, fixture.subject.repoId);
        assert.ok(launchedEnv?.HARNESS_EXECUTION_CREDENTIAL);
        const principal = readRuntimeExecutionPrincipal(edgeRoot, launchedEnv!.HARNESS_EXECUTION_CREDENTIAL!);
        assert.equal(principal?.role, "session");
        assert.equal(principal?.taskId, null);
        assert.equal(principal?.executionId, null);
        assert.deepEqual(principal?.source, { kind: "node", nodeId: fixture.subject.nodeId });
        const created = await runFleetEdgeTask(
          {
            payload: {
              host: "127.0.0.1",
              port: center.port,
              caPath: fixture.certFile,
              nodeId: fixture.subject.nodeId,
              credential: "machine-secret",
              repoId: fixture.subject.repoId,
              executionCredential: launchedEnv!.HARNESS_EXECUTION_CREDENTIAL!,
              principalId: principal!.personId,
              viewRoot,
              quotaBytes: replicaQuota,
              workspaceRoot: edgeRoot,
              action: {
                kind: "task-create",
                taskId: "task-unbound-edge",
                title: "Unbound edge task",
                presetId: "docs-task",
                riskTier: "low",
              },
            },
          },
          async () => `device-token-${fixture.subject.nodeId}`,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const event = makeTaskEventReader({ repoId: fixture.subject.repoId, rootDir: fixture.repo })
          .read()
          .events.find((entry) => entry.type === "task_bootstrapped" && entry.taskId === "task-unbound-edge");
        assert.equal(event?.actor.principal.personId, principal!.personId);
        assert.deepEqual(event?.source, principal!.source);
        assert.ok(
          !readFileSync(dispatchStreamPath(edgeRoot, String(unbound.dispatchId)), "utf8").includes(
            launchedEnv!.HARNESS_EXECUTION_CREDENTIAL!,
          ),
        );
      },
    );
    await t.test("a taskless read-only edge launch receives a center-enforced read-only principal", async () => {
      const readOnly = await edgeHost.fleet.edgeRuntime(
        {
          host: "127.0.0.1",
          port: center.port,
          caPath: fixture.certFile,
          nodeId: fixture.subject.nodeId,
          credential: "machine-secret",
          repoId: fixture.subject.repoId,
          viewRoot,
          quotaBytes: replicaQuota,
          workspaceRoot: edgeRoot,
          method: "repo.agentRuntime.spawn",
          action: {
            runtimeInstanceId: runtimeDefinition.instanceId,
            cwd: { scope: "repo-root" },
            permissionMode: "read-only",
            taskId: null,
            prompt: "Read only through the center-issued execution scope",
            dispatchKey: "unbound-fleet-read-only",
          },
        },
        localAuth,
      );
      assert.equal(readOnly.outcome, "applied", JSON.stringify(readOnly));
      assert.ok(launchedEnv?.HARNESS_EXECUTION_CREDENTIAL);
      const principal = readRuntimeExecutionPrincipal(edgeRoot, launchedEnv!.HARNESS_EXECUTION_CREDENTIAL!);
      assert.equal(principal?.role, "read-only");
      assert.equal(principal?.taskId, null);
      const denied = await runFleetEdgeTask(
        {
          payload: {
            host: "127.0.0.1",
            port: center.port,
            caPath: fixture.certFile,
            nodeId: fixture.subject.nodeId,
            credential: "machine-secret",
            repoId: fixture.subject.repoId,
            executionCredential: launchedEnv!.HARNESS_EXECUTION_CREDENTIAL!,
            principalId: principal!.personId,
            viewRoot,
            quotaBytes: replicaQuota,
            workspaceRoot: edgeRoot,
            action: {
              kind: "task-create",
              taskId: "task-unbound-edge-read-only",
              title: "Must be denied by the read-only execution scope",
              presetId: "docs-task",
              riskTier: "low",
            },
          },
        },
        async () => `device-token-${fixture.subject.nodeId}`,
      );
      assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
      assert.equal(denied.code, "execution_credential_rejected", JSON.stringify(denied));
    });
  },
);
test(
  "an edge dispatch after registered-root migration runs from the new task worktree",
  { timeout: 60_000 },
  async (t) => {
    const probeRoot = mkdtempSync(path.join(tmpdir(), "ha-fleet-transport-probe-"));
    t.after(() => removeTempRepository(probeRoot));
    const installation: RuntimeInstallationWitness = {
        installationId: "edge-codex-installation",
        kindId: "codex",
        executablePath: probeSuccessExecutable(probeRoot),
        version: "1.0.0",
        observedAt: "2026-08-23T00:00:00.000Z",
      },
      codexInstance = {
        instanceId: "edge-codex",
        name: "Edge Codex",
        kindId: installation.kindId,
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        codex: { reasoningEffort: "high" },
        authMode: "subscription",
      },
      fixture = await fleetFixture(t, ["tasks/task-fleet-fleet", "agents"], [installation]);
    t.after(() => fixture.close());
    await registerFixtureRuntimeInstance(fixture.host, fixture.subject.repoId, localAuthFixture(), codexInstance);
    const { repoId, taskId } = fixture.subject,
      // The Agent is installed at the center only; the edge has no ledger and reads it from its mirrored view.
      packageSource = path.join(fixture.repo, "source", "edge-worker");
    mkdirSync(packageSource, { recursive: true });
    writeFileSync(
      path.join(packageSource, "agent.json"),
      `${JSON.stringify({
        schema: "agent-declaration/v1",
        id: "edge-worker",
        name: "Edge Worker",
        instructions: "Deliver the task in its worktree.",
        runtimes: [{ type: "codex" }],
        role: "worker",
      })}\n`,
    );
    const installed = await fixture.host.run(
      repoId,
      { kind: "agent-install", packageSource, expectedVersion: 0, dispatchKey: "edge-worker-install" },
      localAuthFixture(),
    );
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    await waitForFleetPublication(fixture.host, repoId, installed.opId, localAuthFixture());
    let edgeRoot = path.join(fixture.root, "worker-edge"),
      viewRoot = `${edgeRoot}-view`;
    const center = await fixture.center(),
      edgeUserRoot = path.join(fixture.root, "worker-edge-user"),
      remote = path.join(fixture.root, "worker-remote.git"),
      localAuth = localAuthFixture();
    git(fixture.root, "clone", "--bare", "-q", fixture.repo, remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    git(fixture.repo, "fetch", "-q", "origin");
    const branch = git(fixture.repo, "branch", "--show-current");
    git(fixture.repo, "remote", "set-head", "origin", branch);
    git(fixture.root, "clone", "-c", "core.autocrlf=false", "-q", remote, edgeRoot);
    git(edgeRoot, "branch", `--set-upstream-to=origin/${branch}`);
    // The checkout tracks its seed config, but runtime and mirrored ledger files are local.
    writeFileSync(path.join(edgeRoot, ".git/info/exclude"), "/harness/\n/.harness/\n/.worktrees/\n");
    await catchUpReplica({
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull");
    assert.equal(existsSync(path.join(edgeRoot, "harness/agents/edge-worker.json")), true);
    const caPath = fleetEdgeCaPath(edgeUserRoot, repoId);
    mkdirSync(path.dirname(caPath), { recursive: true });
    copyFileSync(fixture.certFile, caPath);
    writeFleetEdgeConfig(edgeUserRoot, repoId, {
      host: "127.0.0.1",
      port: center.port,
      caPath,
      loginUrl: fixture.owners.url,
      loginRealm: "harness",
      loginCertificate: fixture.cert.toString(),
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId,
      viewRoot,
      quotaBytes: replicaQuota,
    });
    registerDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId,
      mode: "remote-edge",
      userRoot: edgeUserRoot,
      createConvenienceLinks: false,
    });
    fixture.owners.signIn(edgeUserRoot, fixture.subject.nodeId, edgeRoot);
    const launchedIn: string[] = [],
      launchedFrom: string[] = [],
      edgeHost = await openDaemonHost({
        daemonId: "fleet-worker-edge",
        userRoot: edgeUserRoot,
        runtimeDiscover: () => [installation],
        runtimeLaunch: (prepared, persistence) => {
          launchedIn.push(prepared.cwd);
          launchedFrom.push(git(prepared.cwd, "rev-parse", "HEAD"));
          const runtime = runtimeProcessFixture(t, persistence);
          let output: ((chunk: string) => void) | null = null;
          return {
            ...runtime,
            onOutput: (listener) => {
              output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              runtime.onExit(listener);
              queueMicrotask(() => {
                // What a worker does in its cwd: change a repository file and commit it.
                writeFileSync(path.join(prepared.cwd, "delivered.txt"), "delivered\n");
                git(prepared.cwd, "add", "delivered.txt");
                git(prepared.cwd, "commit", "-qm", "feat: edge delivery");
                output?.(
                  `${JSON.stringify({ type: "thread.started", thread_id: "edge-worker-session" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "edge worker done" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
                );
                runtime.exit(0);
              });
            },
          };
        },
      });
    fixture.track(() => edgeHost.close());
    await edgeHost.attachmentsSettled();
    await registerFixtureRuntimeInstance(edgeHost, repoId, localAuth, codexInstance, { allowHost: fixture.host });
    const originalHead = git(edgeRoot, "rev-parse", "HEAD"),
      oldRoot = edgeRoot,
      oldViewRoot = viewRoot;
    const claimUnknownHandoff = () =>
      edgeHost.fleet.edgeRuntime(
        {
          host: "127.0.0.1",
          port: center.port,
          caPath: fixture.certFile,
          nodeId: fixture.subject.nodeId,
          credential: "machine-secret",
          repoId,
          viewRoot,
          quotaBytes: replicaQuota,
          workspaceRoot: edgeRoot,
          method: "repo.agentRuntime.handoff",
          action: {
            operation: "claim",
            dispatchId: "dispatch_000000000000000000000000",
            runtimeInstanceId: codexInstance.instanceId,
            prompt: "Continue the unowned dispatch.",
          },
        },
        localAuth,
      );
    git(
      fixture.repo,
      "-c",
      "user.name=Edge Test",
      "-c",
      "user.email=edge@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "center advances",
    );
    git(fixture.repo, "push", "-q", "origin", branch);
    git(fixture.repo, "fetch", "-q", "origin");
    const remoteHead = git(fixture.repo, "rev-parse", `origin/${branch}`);
    assert.notEqual(originalHead, remoteHead);

    const movedRoot = path.join(fixture.root, "worker-edge-moved"),
      movedViewRoot = `${movedRoot}-view`;
    renameSync(oldRoot, movedRoot);
    edgeRoot = movedRoot;
    const migration = await edgeHost.admin({ kind: "update", repoId, rootDir: movedRoot }, localAuth);
    assert.equal(migration.outcome, "applied", JSON.stringify(migration));
    assert.equal(existsSync(oldRoot), false, "the registered old workspace root has been retired");
    const migratedConfig = readFleetEdgeConfig(edgeUserRoot, repoId);
    assert.equal(migratedConfig?.caPath, fleetEdgeCaPath(edgeUserRoot, repoId));
    assert.equal(migratedConfig?.viewRoot, movedViewRoot);
    assert.equal(existsSync(oldViewRoot), false, "the old replica directory moves with the registration");
    viewRoot = movedViewRoot;
    const centerAfterMigration = await readFleetRepositoryMetadataClient({
      hostname: "127.0.0.1",
      port: center.port,
      ca: fixture.cert,
      servername: "localhost",
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId,
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
    });
    await waitForFleetReplicaSequence(
      { viewRoot, repoId, nodeId: fixture.subject.nodeId },
      centerAfterMigration.replicationSequence,
    );

    assert.equal(git(edgeRoot, "status", "--porcelain"), "");
    const matchingHandoff = await claimUnknownHandoff();
    assert.equal(matchingHandoff.code, "runtime_handoff_owner_mismatch", JSON.stringify(matchingHandoff));
    const wrongPushSource = path.join(fixture.root, "wrong-push-source"),
      wrongPush = path.join(fixture.root, "wrong-push.git");
    mkdirSync(wrongPushSource);
    initRepo(wrongPushSource);
    git(fixture.root, "clone", "--bare", "-q", wrongPushSource, wrongPush);
    git(wrongPush, "symbolic-ref", "HEAD", "refs/heads/main");
    git(edgeRoot, "remote", "set-url", "--push", "origin", wrongPush);
    await assert.rejects(claimUnknownHandoff(), { code: "edge_push_url_mismatch" });
    git(edgeRoot, "config", "--unset-all", "remote.origin.pushurl");
    await assert.rejects(
      edgeHost.spawnRuntime(
        repoId,
        {
          agentId: "edge-worker",
          taskId,
          arrangementId: "mismatched-arrangement",
          dispatchKey: "remote-edge-mismatched-arrangement",
          prompt: "A mismatched arrangement must not claim this round.",
        },
        localAuth,
      ),
      { code: "invalid_proof" },
      "the center must reject an arrangement id forwarded by the remote edge when it does not own the round",
    );
    const receipt = await edgeHost.fleet.edgeRuntime(
      {
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot: edgeRoot,
        method: "repo.agentRuntime.spawn",
        action: { agentId: "edge-worker", taskId, dispatchKey: "remote-edge-worker" },
      },
      localAuth,
    );
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const worktree = path.join(edgeRoot, ".worktrees", taskId);
    assert.deepEqual(launchedIn, [worktree], "the worker runs in the migrated task worktree");
    assert.deepEqual(launchedFrom, [remoteHead], "the worktree starts at the published default branch");
    assert.equal(git(edgeRoot, "rev-parse", `refs/heads/${branch}`), originalHead);
    assert.equal(
      path.dirname(path.dirname(launchedIn[0] ?? "")),
      edgeRoot,
      "the dispatch runtime resolves its worktree from the migrated registration root",
    );
    // Settlement outcome and archive publication belong to root-cause A; see artifacts/settlement-needs.md.
  },
);
test(
  "remote-edge control answers once the replica is installed after the center recovers",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const initialCenter = await fixture.center(),
      unavailablePort = initialCenter.port;
    await initialCenter.close();
    const workspaceRoot = path.join(fixture.root, "startup-recovery-edge"),
      userRoot = path.join(fixture.root, "startup-recovery-user"),
      repoId = fixture.subject.repoId;

    mkdirSync(path.join(workspaceRoot, "harness"), { recursive: true });
    writeFileSync(
      path.join(workspaceRoot, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: startup-recovery-edge\n" +
        "layout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    const caDir = fleetEdgeConfigDir(userRoot, repoId);
    mkdirSync(caDir, { recursive: true });
    copyFileSync(fixture.certFile, path.join(caDir, "center-ca.pem"));
    writeFleetEdgeConfig(userRoot, repoId, {
      host: "127.0.0.1",
      port: unavailablePort,
      caPath: "center-ca.pem",
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId,
      viewRoot: "replica",
      quotaBytes: replicaQuota,
    });
    writeDaemonRegistryRepo({
      canonicalRoot: workspaceRoot,
      repoId,
      userRoot,
      mode: "remote-edge",
      authoredBranch: "main",
      createConvenienceLinks: false,
    });
    const runtime = openFleetEdgeRuntime({
      readBinding: () => fixture.owners.binding(fixture.subject.nodeId),
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      controlBinding: () => fixture.owners.binding(fixture.subject.nodeId),
      resolveLocation() {
        return resolveRuntimeLocation(userRoot, repoId);
      },
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "startup-recovery-user"),
        daemonId: "startup-recovery-edge",
        endpoint: path.join(fixture.root, "startup-recovery.sock"),
      },
      ports: {
        runtimeInstances: () => [],
        prepareRuntimeLaunch: async () => {
          throw new Error("runtime launch is not part of startup recovery");
        },
        prepareDaemonGitEnvironment: async () => null,
      },
    });
    fixture.track(() => runtime.close());
    // Edge control answers from the replica the resident stream installs; with the center down there
    // is none yet, so every control read says so locally instead of hanging on the center.
    const awaitMissing = () => runtime.run("repo.agentRuntime.sessions.await", { runtimeSessionIds: ["missing"] });
    await assert.rejects(runtime.run("repo.agentRuntime.overview", { limit: 1 }), { code: "replica_unavailable" });
    await assert.rejects(awaitMissing(), { code: "replica_unavailable" });

    const recoveredCenter = await fixture.center(unavailablePort);
    await catchUpReplica({
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      port: recoveredCenter.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot: path.join(workspaceRoot, "replica"),
      diskQuotaBytes: replicaQuota,
    });
    const concurrent = await Promise.all([awaitMissing(), awaitMissing()]);
    assert.equal(concurrent.length, 2);
    for (const result of concurrent) {
      assert.deepEqual(result.sessions, []);
      assert.deepEqual(result.unavailable, [{ runtimeSessionId: "missing", code: "runtime_session_not_found" }]);
    }
    const recovered = await runtime.run("repo.agentRuntime.overview", { limit: 1 });
    assert.deepEqual(recovered.sessions, []);
    assert.ok(recovered.cut, "successful control preparation materializes the owner-bound read cut");
    // Reuse this resident owner: no close/reopen or cache-key change can hide a stale closure.
    const movedRoot = `${workspaceRoot}-moved`;
    renameSync(workspaceRoot, movedRoot);
    updateDaemonRepo({ repoId, userRoot, canonicalRoot: movedRoot, createConvenienceLinks: false });
    const moved = await forward({
      userRoot,
      repoId,
      intent: runtimeForwardingIntent("repo.tasks.autoClaimCandidates", {}),
      auth: { transportKind: "unix-socket" },
      oidc: {} as IdentitySessionPort,
      runRuntime: (payload) => runtime.run(payload.method as "repo.tasks.autoClaimCandidates", payload.action as never),
    });
    assert.ok(
      Array.isArray(moved?.candidates),
      "the same runtime owner sends through the moved CA and endpoint snapshot",
    );
    assert.equal(existsSync(workspaceRoot), false, "no effect recreates the retired workspace");
  },
);

test("closing an edge runtime skips work queued behind an unfinished reconciliation", async () => {
  let releaseBinding!: () => void;
  const bindingGate = new Promise<void>((resolve) => {
    releaseBinding = resolve;
  });
  const started: string[] = [];
  const queue = createFleetEdgeRuntimeWorkQueue((error) => {
    throw error;
  });
  const first = queue.schedule(async () => {
    started.push("first");
    await bindingGate;
  });
  await Promise.resolve();
  const second = queue.schedule(() => {
    started.push("second");
  });
  queue.close();
  releaseBinding();
  await Promise.all([first, second]);
  assert.deepEqual(started, ["first"], "close must prevent queued work from reading the ended Keycloak session");
});

test(
  "fleet runtime pages every session from an owner-bound replica while the center is offline",
  { timeout: 180_000 },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      workspaceRoot = path.join(fixture.root, "paged-runtime-edge"),
      viewRoot = path.join(fixture.root, "paged-runtime-view"),
      spawnedProcesses: ReturnType<typeof runtimeProcessFixture>[] = [];
    mkdirSync(path.join(workspaceRoot, "harness"), { recursive: true });
    writeFileSync(
      path.join(workspaceRoot, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: paged-runtime-edge\n" +
        "layout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    const runtime = openFleetEdgeRuntime({
      readBinding: () => fixture.owners.binding(fixture.subject.nodeId),
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      controlBinding: () => fixture.owners.binding(fixture.subject.nodeId),
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot,
        method: "repo.agentRuntime.spawn",
        action: {},
      }),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "paged-runtime-user"),
        daemonId: "paged-runtime-edge",
        endpoint: path.join(fixture.root, "paged-runtime.sock"),
      },
      ports: scheduleRuntimePorts(),
      launch: (_prepared, persistence) => {
        const proc = runtimeProcessFixture(t, persistence);
        spawnedProcesses.push(proc);
        return {
          ...proc,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
        };
      },
    });
    fixture.track(() => runtime.close());
    fixture.track(() => {
      for (const proc of spawnedProcesses) proc.terminate();
    });
    const catchUp = () =>
      catchUpReplica({
        readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
        port: center.port,
        ca: fixture.cert,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        diskQuotaBytes: replicaQuota,
      });
    await catchUp();
    const replicaSync = startResidentReplicaSync({
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    t.after(() => replicaSync.close());
    const sessionIds: string[] = [];
    for (let index = 0; index < 17; index += 1) {
      if (t.signal.aborted) break;
      const launched = await runtime.run("repo.agentRuntime.spawn", {
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Remain active for the replica pagination probe.",
        dispatchKey: `replica-page-${index}`,
      });
      assert.equal(launched.outcome, "applied", JSON.stringify(launched));
      sessionIds.push(String(launched.runtimeSessionId));
    }
    await runtime.reconcile();
    mkdirSync(path.join(workspaceRoot, ".harness"), { recursive: true });
    writeFileSync(
      path.join(workspaceRoot, ".harness", "settings.local.json"),
      JSON.stringify({ schema: "settings-local/v1", locale: "en-US", runtime: { allowedInstances: [] } }),
      "utf8",
    );
    await catchUp();
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Project access was revoked on this node, without materializing the workspace.",
        dispatchKey: "replica-revoked",
      }),
      { code: "runtime_instance_not_allowed" },
    );
    await replicaSync.close();
    await center.close();
    const payloads: Record<string, unknown>[] = [],
      pageSizes: number[] = [];
    const sessions = await readFleetRuntimeSessionsPaged(async (payload) => {
      payloads.push(payload);
      const result = await runtime.run("repo.agentRuntime.overview", payload);
      assert.ok(result.cut);
      assert.ok(result.freshness);
      pageSizes.push((result.sessions as unknown[]).length);
      return result;
    });
    assert.deepEqual(sessions.map((session) => session.runtimeSessionId).sort(), sessionIds.sort());
    assert.deepEqual(pageSizes, [16, 1], "read through the terminal page exactly once");
    assert.deepEqual(payloads, [
      { limit: 16 },
      { limit: 16, cursor: `runtime-session:${sessions[15]!.runtimeSessionId}` },
    ]);
    const detail = await runtime.run("repo.agentRuntime.sessions.read", {
      runtimeSessionId: sessions[16]!.runtimeSessionId,
    });
    assert.equal((detail.session as { runtimeSessionId: string }).runtimeSessionId, sessions[16]!.runtimeSessionId);
    t.diagnostic(
      `offline replica: ${sessions.length} sessions, pages=${pageSizes.join("+")}, detail=${sessions[16]!.runtimeSessionId}`,
    );
  },
);

test(
  "edge runtime accepts contracted executor and recovery spawn fields while rejecting bogusField",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      workspaceRoot = path.join(fixture.root, "edge-allowlist-workspace"),
      viewRoot = path.join(fixture.root, "edge-allowlist-view"),
      callerExecutor = { kind: "agent", id: "claude-session:edge-allowlist-1" } as const;
    mkdirSync(path.join(workspaceRoot, "harness"), { recursive: true });
    initRepo(workspaceRoot);
    writeFileSync(
      path.join(workspaceRoot, "harness/harness.yaml"),
      readFileSync(path.join(fixture.repo, "harness/harness.yaml")),
    );
    git(workspaceRoot, "add", "harness");
    git(workspaceRoot, "commit", "-qm", "edge allowlist harness");
    await catchUpReplica({
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    assert.equal(applyFleetMirrorCut(viewRoot, fixture.subject.repoId, workspaceRoot, "pull").outcome, "applied");
    const replicaSync = startResidentReplicaSync({
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    t.after(() => replicaSync.close());
    const ownerBinding = await fixture.owners.binding(fixture.subject.nodeId);
    const runtime = openFleetEdgeRuntime({
      readBinding: () => ownerBinding,
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      controlBinding: () => ({
        ...ownerBinding,
        actor: { ...ownerBinding.actor, executor: callerExecutor },
      }),
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot,
        method: "repo.agentRuntime.spawn",
        action: {},
      }),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "edge-allowlist-user"),
        daemonId: "edge-allowlist-daemon",
        endpoint: path.join(fixture.root, "edge-allowlist.sock"),
      },
      ports: scheduleRuntimePorts(),
      launch: (_prepared, persistence) => {
        const proc = runtimeProcessFixture(t, persistence);
        let output: ((chunk: string) => void) | null = null;
        return {
          ...proc,
          onOutput: (listener) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            proc.onExit(listener);
            queueMicrotask(() => {
              output?.(
                `${JSON.stringify({ type: "thread.started", thread_id: "edge-allowlist-provider" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "edge exited" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
              );
              proc.exit(0);
            });
          },
        };
      },
    });
    fixture.track(() => runtime.close());
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Reject unknown field.",
        dispatchKey: "edge-bogus",
        bogusField: true,
      }),
      { code: "invalid_runtime_spawn" },
    );
    const first = await runtime.run("repo.agentRuntime.spawn", {
      runtimeInstanceId: definition.instanceId,
      cwd: { scope: "repo-root" },
      prompt: "First edge dispatch with caller executor.",
      taskId: fixture.subject.taskId,
      dispatchKey: "edge-exec-first",
      executor: callerExecutor,
    });
    assert.equal(first.outcome, "applied", JSON.stringify(first));
    await fixture.host.awaitRuntimeSessions(
      fixture.subject.repoId,
      { runtimeSessionIds: [String(first.runtimeSessionId)] },
      { ...localAuthFixture(), connectionSignal: t.signal },
    );
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await runtime.reconcile();
      await catchUpReplica({
        readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
        port: center.port,
        ca: fixture.cert,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        diskQuotaBytes: replicaQuota,
      });
      const shown = await fixture.host.read(
        fixture.subject.repoId,
        "repo.task.dispatches",
        { taskId: fixture.subject.taskId },
        localAuthFixture(),
      );
      const row = (shown.dispatches as Array<Record<string, unknown>>).find(
        (entry) => entry.dispatchId === first.dispatchId,
      );
      if (row?.status === "stopped") break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const taskShow = await fixture.host.run(
        fixture.subject.repoId,
        { kind: "task-show", taskId: fixture.subject.taskId },
        localAuthFixture(),
      ),
      taskRevision = Number(JSON.parse(String(taskShow.evidence)).revision);
    const recovered = await runtime.run("repo.agentRuntime.spawn", {
      runtimeInstanceId: definition.instanceId,
      cwd: { scope: "repo-root" },
      prompt: "Recover edge dispatch with recovery + executor.",
      taskId: fixture.subject.taskId,
      dispatchKey: "edge-exec-recover",
      executor: callerExecutor,
      recovery: {
        dispatchId: String(first.dispatchId),
        executionId: fixture.subject.executionId,
        expectedVersion: taskRevision,
      },
    });
    assert.equal(recovered.outcome, "applied", JSON.stringify(recovered));
    assert.notEqual(recovered.dispatchId, first.dispatchId);
    assert.deepEqual(recovered.recovery, {
      schema: "task-dispatch-recovery/v1",
      taskId: fixture.subject.taskId,
      executionId: fixture.subject.executionId,
      expectedVersion: taskRevision,
      sourceDispatchId: String(first.dispatchId),
      idempotencyKey: "edge-exec-recover",
      dispatchId: String(recovered.dispatchId),
      runtimeSessionId: String(recovered.runtimeSessionId),
      replayed: false,
    });
  },
);
