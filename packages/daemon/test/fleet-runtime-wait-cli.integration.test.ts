// harness-test-tier: integration
import { registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { createIdentitySession } from "../src/daemon-host/identity-session.ts";
import { managedRbacSessionStore } from "@harness-anything/authorization/keycloak/managed-rbac-service";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { readFleetOperationalClient } from "../src/daemon-host/fleet/peer.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { fleetFixture, git, initRepo, localAuthFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
const replicaQuota = 64 * 1024 * 1024;
function fixtureProbeExecutable(rootDir: string): string {
  if (process.platform !== "win32") return "/usr/bin/true";
  const binDir = path.join(rootDir, "fixture-bin");
  mkdirSync(binDir, { recursive: true });
  const stub = path.join(binDir, "codex-probe-ok.cmd");
  writeFileSync(stub, "@exit /b 0\r\n", "utf8");
  return stub;
}
for (const scenario of ["status", "foreground", "failed", "cancelled", "reconnect", "planned", "offline"] as const)
  test(`edge CLI wait: ${scenario}`, { timeout: 60_000 }, async (t) => {
    const foreground = scenario !== "status" && scenario !== "reconnect" && scenario !== "offline";
    const expectedOutcome = scenario === "failed" ? "failed" : scenario === "cancelled" ? "cancelled" : "succeeded";
    const probeRoot = mkdtempSync(path.join(tmpdir(), "ha-fleet-wait-probe-"));
    t.after(() => removeTempRepository(probeRoot));
    const installation: RuntimeInstallationWitness = {
        installationId: "edge-codex-installation",
        kindId: "codex",
        executablePath: fixtureProbeExecutable(probeRoot),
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
      fixture = await fleetFixture(
        t,
        ["tasks/task-fleet-fleet", "agents"],
        [installation],
        "local",
        undefined,
        undefined,
        scenario !== "planned",
      );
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
      { kind: "agent-install", packageSource, expectedVersion: 0, idempotencyKey: "edge-worker-install" },
      localAuthFixture(),
    );
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    await waitForFleetPublication(fixture.host, repoId, installed.opId, localAuthFixture());
    const waitStarted = Promise.withResolvers<void>();
    const waitReconnected = Promise.withResolvers<void>();
    let awaitRequests = 0;
    const openCenter = (port?: number) =>
      fixture.hold(
        listenFleetTls({
          host: {
            ...fixture.host,
            awaitRuntimeSessions: async (...args) => {
              awaitRequests += 1;
              const waiting = fixture.host.awaitRuntimeSessions(...args);
              waitStarted.resolve();
              if (awaitRequests >= 2) waitReconnected.resolve();
              return waiting;
            },
          },
          ...fixture.writerOptions,
          stateRoot: fixture.stateRoot,
          key: fixture.key,
          cert: fixture.cert,
          replicaDiskQuotaBytes: replicaQuota,
          ...(port === undefined ? {} : { port }),
          authenticate: (nodeId, credential) => nodeId === fixture.subject.nodeId && credential === "machine-secret",
          nodeOwner: fixture.owners.nodeOwner,
          verifyHuman: fixture.owners.verifyHuman,
        }),
      );
    const center = await openCenter(),
      edgeRoot = path.join(fixture.root, "worker-edge"),
      edgeUserRoot = path.join(fixture.root, "worker-edge-user"),
      viewRoot = path.join(fixture.root, "worker-edge-view"),
      remote = path.join(fixture.root, "worker-remote.git"),
      localAuth = localAuthFixture();
    let edgeKeycloakAvailable = true;
    let interactiveSessionAvailable = true;
    const edgeFetch: typeof fetch = (...args) =>
      edgeKeycloakAvailable
        ? fixture.owners.keycloak.fetch(...args)
        : Promise.reject(new Error("Keycloak is unavailable for the offline wait scenario."));
    mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
    initRepo(edgeRoot);
    writeFileSync(
      path.join(edgeRoot, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: worker-edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    git(edgeRoot, "add", "harness");
    git(edgeRoot, "commit", "-qm", "edge harness");
    git(fixture.root, "init", "--bare", "-q", remote);
    git(edgeRoot, "remote", "add", "origin", remote);
    git(edgeRoot, "push", "-q", "-u", "origin", git(edgeRoot, "branch", "--show-current"));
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
    registerDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId,
      mode: "remote-edge",
      userRoot: edgeUserRoot,
      createConvenienceLinks: false,
    });
    const config = {
      host: "127.0.0.1",
      port: center.port,
      caPath: fixture.certFile,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId,
      viewRoot,
      quotaBytes: replicaQuota,
    };
    writeFleetEdgeConfig(edgeUserRoot, repoId, config);
    mkdirSync(path.join(edgeUserRoot, "rbac"), { recursive: true });
    writeFileSync(
      path.join(edgeUserRoot, "rbac", "config.json"),
      JSON.stringify({ schema: "harness-managed-rbac/v1", mode: "external" }),
    );
    managedRbacSessionStore(edgeUserRoot, `${fixture.owners.url}/realms/harness`, "harness").write(
      JSON.stringify({
        schema: "harness-oidc-session/v3",
        issuer: `${fixture.owners.url}/realms/harness`,
        accessToken: `device-token-${fixture.subject.nodeId}`,
        subject: "person-owner",
        personId: "person-owner",
        expiresAt: Date.now() + 3_600_000,
        roles: [],
        loginTarget: edgeRoot,
        authority: { url: fixture.owners.url, realm: "harness" },
      }),
    );
    // status() starts a background renewal loop. Retire this bootstrap owner before
    // the daemon takes over, or it can renew through the still-online fixture.
    const bootstrap = createIdentitySession(edgeUserRoot, {
      fetch: fixture.owners.keycloak.fetch,
      loginAuthority: async () => ({
        url: fixture.owners.url,
        realm: "harness",
        clientId: `harness-node-${fixture.subject.nodeId}`,
      }),
    });
    try {
      assert.equal((await bootstrap.status(edgeRoot)).authenticated, true);
    } finally {
      await bootstrap.close?.();
    }
    let finish: (() => void) | undefined,
      cancel: (() => void) | undefined,
      terminateCalls = 0;
    const launchedIn: string[] = [],
      edgeHost = await openDaemonHost({
        daemonId: "fleet-worker-edge",
        userRoot: edgeUserRoot,
        oidc: createIdentitySession(edgeUserRoot, { fetch: edgeFetch }),
        runtimeDiscover: () => [installation],
        runtimeLaunch: (prepared, persistence) => {
          launchedIn.push(prepared.cwd);
          let output: ((chunk: string) => void) | null = null;
          const pid = syntheticStoppedPid(launchedIn.length);
          return {
            pid,
            onOutput: (listener) => {
              output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (exit) => {
              cancel = () => {
                recordStoppedFixtureContainment(persistence, pid);
                exit(0);
              };
              finish = () => {
                // What a worker does in its cwd: change a repository file and commit it.
                writeFileSync(path.join(prepared.cwd, "delivered.txt"), "delivered\n");
                git(prepared.cwd, "add", "delivered.txt");
                git(prepared.cwd, "commit", "-qm", "feat: edge delivery");
                output?.(
                  `${JSON.stringify({ type: "thread.started", thread_id: "edge-worker-session" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "edge worker done" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
                );
                recordStoppedFixtureContainment(persistence, pid);
                exit(scenario === "failed" ? 1 : 0);
              };
            },
            terminate: () => {
              terminateCalls += 1;
              cancel?.();
            },
          };
        },
      });
    fixture.track(() => edgeHost.close());
    await edgeHost.attachmentsSettled();
    await edgeHost.runtimeInstance("daemon.runtimeInstance.create", codexInstance, localAuth);
    let edgeAwaitRouteCount = 0;
    const sessionPrincipalMethods: string[] = [];
    const sessionPrincipalRoutesSeen: string[] = [];
    const fleetRuntimeMethodsSeen: string[] = [];
    const edgeAwaitRouteWaiters = new Map<number, () => void>(),
      waitForEdgeAwaitRoute = (count: number) => {
        if (edgeAwaitRouteCount >= count) return Promise.resolve();
        return new Promise<void>((resolve) => edgeAwaitRouteWaiters.set(count, resolve));
      },
      protocolHost = new Proxy(edgeHost, {
        get(target, property, receiver) {
          if (property === "fleet")
            return {
              ...target.fleet,
              edgeRuntime: async (...args: Parameters<typeof target.fleet.edgeRuntime>) => {
                fleetRuntimeMethodsSeen.push(`${args[0].method}:${String(args[0].action.kind)}`);
                if (args[0].method === "repo.agentRuntime.sessions.await") {
                  edgeAwaitRouteCount += 1;
                  edgeAwaitRouteWaiters.get(edgeAwaitRouteCount)?.();
                }
                return target.fleet.edgeRuntime(...args);
              },
            };
          if (property === "awaitRuntimeSessions")
            return async (...args: Parameters<typeof target.awaitRuntimeSessions>) => {
              edgeAwaitRouteCount += 1;
              edgeAwaitRouteWaiters.get(edgeAwaitRouteCount)?.();
              return target.awaitRuntimeSessions(...args);
            };
          return Reflect.get(target, property, receiver);
        },
      }),
      transport = createUnixSocketTransportServer({
        daemonId: "fleet-worker-edge",
        socketPath: localUserDaemonEndpoint(edgeUserRoot, "fleet-worker-edge"),
        createProtocolServer: (authContext, emit, _connectionId, connectionSignal) =>
          createJsonRpcProtocolServer({
            host: protocolHost,
            build: { commit: null },
            authContext: { ...authContext, connectionSignal },
            sessionIndependentRead: (method, params) => {
              const repo = params.repo;
              return (
                [
                  "repo.agentRuntime.overview",
                  "repo.agentRuntime.sessions.read",
                  "repo.agentRuntime.sessions.await",
                ].includes(method) &&
                typeof repo === "object" &&
                repo !== null &&
                !Array.isArray(repo) &&
                "repoId" in repo &&
                repo.repoId === repoId
              );
            },
            sessionPrincipal: (method, params) => {
              sessionPrincipalMethods.push(method);
              const payload = params.payload,
                action = payload && typeof payload === "object" ? (payload as Record<string, unknown>).action : null;
              sessionPrincipalRoutesSeen.push(
                `${method}:${action && typeof action === "object" ? `${String((action as Record<string, unknown>).kind)}:${String((action as Record<string, unknown>).method)}` : "no-action"}`,
              );
              if (!interactiveSessionAvailable)
                throw Object.assign(new Error("The active interactive Keycloak session is unavailable."), {
                  code: "authentication_required",
                });
              return edgeHost.sessionPrincipal({ ...authContext, connectionSignal }, method, params);
            },
            emit,
          }),
      });
    await transport.start();
    fixture.track(() => transport.stop());
    const invoke = async (args: string[]) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HARNESS_")));
      const child = spawn(
        process.execPath,
        [path.resolve("packages/cli/src/index.ts"), "--root", edgeRoot, "--json", ...args],
        {
          env: { ...env, HARNESS_DAEMON_USER_ROOT: edgeUserRoot, HARNESS_DAEMON_ID: "fleet-worker-edge" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      fixture.track(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      });
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      return { code, stdout, stderr, receipt: JSON.parse(stdout) };
    };
    const launching = invoke([
      "agent",
      "run",
      "edge-worker",
      "--task",
      taskId,
      ...(foreground ? ["--no-stream"] : ["--detach"]),
    ]);
    let receipt;
    if (foreground) {
      await Promise.race([
        waitStarted.promise,
        launching.then((result) => {
          throw new Error(`CLI exited before starting its wait: ${JSON.stringify(result)}`);
        }),
      ]);
      assert.equal(awaitRequests, 1);
      if (scenario === "cancelled") {
        const overview = await fixture.host.read(repoId, "repo.agentRuntime.overview", {}, fixture.auth);
        const cancelled = await invoke(["runtime", "cancel", overview.sessions[0].runtimeSessionId]);
        assert.equal(cancelled.code, 0, JSON.stringify(cancelled));
      } else finish!();
      const launched = await launching;
      assert.equal(launched.code, expectedOutcome === "succeeded" ? 0 : 1, JSON.stringify(launched));
      assert.equal(launched.receipt.outcome, expectedOutcome, JSON.stringify(launched));
      receipt = launched.receipt.spawn;
    } else {
      const launched = await launching;
      receipt = launched.receipt;
      assert.equal(launched.code, 0, JSON.stringify(launched));
      const ordinary = await invoke(["runtime", "status", receipt.runtimeSessionId]);
      assert.equal(ordinary.code, 0, JSON.stringify(ordinary));
      const byDispatch = await fixture.host.read(
        repoId,
        "repo.agentRuntime.sessions.read",
        { taskId, dispatchId: receipt.dispatchId },
        fixture.auth,
      );
      assert.equal(byDispatch.session.runtimeSessionId, receipt.runtimeSessionId);
      await assert.rejects(
        fixture.host.read(
          repoId,
          "repo.agentRuntime.sessions.read",
          { taskId, dispatchId: "dispatch_000000000000000000000000" },
          fixture.auth,
        ),
        { code: "runtime_session_not_found" },
      );
      let waiting: ReturnType<typeof invoke>;
      if (scenario === "offline") {
        const sessionStore = managedRbacSessionStore(edgeUserRoot, `${fixture.owners.url}/realms/harness`, "harness"),
          session = JSON.parse(sessionStore.read()!);
        // The offline grant has no locally known deadline. Expire only the access token so an
        // unreachable Keycloak yields the persisted replica identity for this read.
        edgeKeycloakAvailable = false;
        const offlineSession = JSON.stringify({ ...session, expiresAt: Date.now() - 1, sessionExpiresAt: null });
        sessionStore.write(offlineSession);
        interactiveSessionAvailable = false;
        const activeAwaitRouteCount = edgeAwaitRouteCount + 1;
        const sessionPrincipalCallCount = sessionPrincipalMethods.length;
        waiting = invoke(["runtime", "status", receipt.runtimeSessionId, "--wait", "--no-stream"]);
        await Promise.race([
          waitForEdgeAwaitRoute(activeAwaitRouteCount),
          waiting.then((result) => {
            throw new Error(
              `offline wait exited before reaching the edge await route: ${JSON.stringify({
                result,
                sessionPrincipalMethods,
                sessionPrincipalRoutesSeen,
                fleetRuntimeMethodsSeen,
              })}`,
            );
          }),
        ]);
        assert.equal(
          sessionPrincipalMethods.slice(sessionPrincipalCallCount).includes("repo.agentRuntime.cancel"),
          false,
          "offline runtime reads must bypass the interactive session principal check",
        );
        assert.equal(awaitRequests, 0, "offline edge wait must not open center operational await");
        const cancelAuthCallCount = sessionPrincipalMethods.length;
        const cancelled = await invoke(["runtime", "cancel", receipt.runtimeSessionId]);
        assert.notEqual(cancelled.code, 0, JSON.stringify(cancelled));
        assert.equal(
          sessionPrincipalMethods.slice(cancelAuthCallCount).includes("repo.agentRuntime.cancel"),
          true,
          "offline runtime cancellation must retain the interactive session principal check",
        );
        assert.equal(terminateCalls, 0, "offline read identity must not authorize runtime cancellation");
        const steerAuthCallCount = sessionPrincipalMethods.length;
        const steered = await invoke(["runtime", "steer", receipt.runtimeSessionId, "--prompt", "unauthorized steer"]);
        assert.notEqual(steered.code, 0, JSON.stringify(steered));
        assert.equal(
          sessionPrincipalMethods.slice(steerAuthCallCount).includes("repo.agentRuntime.steer"),
          true,
          "offline runtime steer must retain the interactive session principal check",
        );
        assert.equal(
          readDispatchStream(edgeRoot, String(receipt.dispatchId))?.records.some(
            (record) => record.kind === "steer_requested",
          ),
          false,
          "offline read identity must not append a runtime steer",
        );
        assert.equal(awaitRequests, 0, "offline cancellation must not reach the center");
        await sessionStore.withLock(async () => {
          assert.ok(sessionStore.read() === offlineSession, "offline wait must retain the original device grant");
          sessionStore.write(JSON.stringify(session));
          edgeKeycloakAvailable = true;
        });
        interactiveSessionAvailable = true;
        finish!();
      } else {
        waiting = invoke(["runtime", "status", receipt.runtimeSessionId, "--wait", "--no-stream"]);
        await Promise.race([
          waitStarted.promise,
          waiting.then((early) => {
            throw new Error(`--wait exited before reaching the center: ${JSON.stringify(early)}`);
          }),
        ]);
        assert.equal(awaitRequests, 1);
      }
      if (scenario === "reconnect") {
        // dec_DD232DD28712672DE20E7D19DE CH2: transient Fleet connection drops while runtime is
        // still running must automatically reconnect within the single `ha runtime status --wait`
        // invocation rather than exiting with bootstrap_failed.
        center.disconnectNode(fixture.subject.nodeId);
        await Promise.race([
          waitReconnected.promise,
          waiting.then((early) => {
            throw new Error(
              `--wait exited on transient Fleet disconnect instead of reconnecting: ${JSON.stringify(early)}`,
            );
          }),
        ]);
        assert.ok(
          awaitRequests >= 2,
          `expected automatic reconnect onto center after drop, got ${String(awaitRequests)}`,
        );
      }
      if (scenario !== "offline") finish!();
      const waited = await waiting;
      assert.equal(waited.code, 0, JSON.stringify(waited));
      assert.equal(waited.receipt.outcome, "succeeded", JSON.stringify(waited));
    }
    await assert.rejects(
      readFleetOperationalClient({
        readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
        port: center.port,
        ca: fixture.cert,
        nodeId: fixture.subject.nodeId,
        credential: "unknown-test-credential",
        repoId,
        method: "repo.agentRuntime.sessions.await",
        payload: { runtimeSessionIds: [receipt.runtimeSessionId] },
      }),
      { code: "authentication_failed" },
    );
    const worktree = path.join(edgeRoot, ".worktrees", taskId);
    assert.deepEqual(
      launchedIn.map((entry) => realpathSync.native(entry)),
      [realpathSync.native(worktree)],
      "the worker runs in the task's worktree, not the node's main checkout",
    );
    const settled = async () =>
      (
        await fixture.host.read(
          repoId,
          "repo.agentRuntime.sessions.read",
          { runtimeSessionId: receipt.runtimeSessionId },
          fixture.auth,
        )
      ).session.activity.outcome;
    await fixture.host.awaitRuntimeSessions(
      repoId,
      { runtimeSessionIds: [String(receipt.runtimeSessionId)] },
      { ...fixture.auth, connectionSignal: t.signal },
    );
    assert.equal(await settled(), expectedOutcome, JSON.stringify(fixture.runtimeArchiveReceipts));
  });
