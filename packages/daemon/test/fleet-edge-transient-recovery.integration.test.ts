// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { pathToFileURL } from "node:url";
import { managedRbacSessionStore } from "@harness-anything/authorization/keycloak/managed-rbac-service";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { createIdentitySession } from "../src/daemon-host/identity-session.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { CAUSAL_CONTEXT_MAX_BYTES } from "../src/daemon-host/dispatch-causal-context.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { mirroredPlanContract } from "../src/daemon-host/fleet-edge-review-helpers.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { runFleetEdgeTask } from "../src/daemon-host/fleet-edge-task.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { FleetFault } from "../src/daemon-host/fleet/center-types.ts";
import { FLEET_CHUNK_BYTES, FLEET_FRAME_BYTES } from "../src/daemon-host/fleet/command-protocol.ts";
import { readFleetOperationalClient } from "../src/daemon-host/fleet/peer.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { publishSubmittedCut } from "../src/daemon-host/submitted-cut-publication.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import {
  recordStoppedFixtureContainment,
  runtimeProcessFixture,
  syntheticStoppedPid,
} from "./fixtures/runtime-process.ts";
import { probeSuccessExecutable } from "./fixtures/runtime-stub.ts";
import { fleetFixture, git, initRepo, localAuthFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { definition, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { evidence } from "./task-surface.fixtures.ts";

const replicaQuota = 64 * 1024 * 1024;

test(
  "CH2.1: edge sessions.await reconnects across Fleet connection drops until runtime settles instead of bootstrap_failed",
  { timeout: 60_000 },
  async (t) => {
    const f = await fleetFixture(t, ["tasks/task-fleet-fleet"], [], "local");
    const { repoId, nodeId } = f.subject,
      edgeRoot = path.join(f.root, "wait-edge"),
      edgeUserRoot = path.join(f.root, "wait-edge-user"),
      viewRoot = path.join(f.root, "wait-edge-view");
    mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
    initRepo(edgeRoot);
    writeFileSync(
      path.join(edgeRoot, "harness", "harness.yaml"),
      "schema: harness-anything/v1\nname: wait-edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    mkdirSync(edgeUserRoot, { recursive: true });
    registerBootstrappedDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId,
      userRoot: edgeUserRoot,
      mode: "remote-edge",
      createConvenienceLinks: false,
    });

    let awaitCalls = 0;
    const firstParked = Promise.withResolvers<void>(),
      secondParked = Promise.withResolvers<void>(),
      settleRuntime = Promise.withResolvers<void>();

    const center = await f.hold(
      listenFleetTls({
        host: {
          ...f.host,
          awaitRuntimeSessions: async (_repo, payload, auth) => {
            awaitCalls += 1;
            if (awaitCalls === 1) {
              firstParked.resolve();
              return new Promise<never>((_, reject) => {
                auth.connectionSignal?.addEventListener(
                  "abort",
                  () => reject(auth.connectionSignal?.reason ?? new Error("Fleet connection closed")),
                  { once: true },
                );
              });
            }
            secondParked.resolve();
            await settleRuntime.promise;
            const id = String((payload.runtimeSessionIds as readonly string[] | undefined)?.[0] ?? "runtime-wait-1");
            return {
              schema: "command-receipt/v2",
              ok: true,
              command: "runtime-status",
              mode: "any",
              outcome: "succeeded",
              runtimeSessionId: id,
              sessions: [
                {
                  runtimeSessionId: id,
                  outcome: "succeeded",
                  exitCode: 0,
                  code: null,
                  reason: null,
                  resultText: "settled after reconnect",
                },
              ],
              inFlight: [],
              unavailable: [],
              summary: "settled after reconnect",
              exitCode: 0,
            };
          },
        },
        ...f.writerOptions,
        stateRoot: f.stateRoot,
        key: f.key,
        cert: f.cert,
        replicaDiskQuotaBytes: replicaQuota,
        authenticate: (candidateNodeId, credential) => candidateNodeId === nodeId && credential === "machine-secret",
        nodeOwner: f.owners.nodeOwner,
        verifyHuman: f.owners.verifyHuman,
      }),
    );
    await catchUpReplica({
      readAccessToken: f.owners.readAccessToken(nodeId),
      port: center.port,
      ca: f.cert,
      servername: "localhost",
      nodeId,
      credential: "machine-secret",
      principalId: "person-owner",
      repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });

    const runtime = openFleetEdgeRuntime({
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: f.certFile,
        servername: "localhost",
        nodeId,
        credential: "machine-secret",
        repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot: edgeRoot,
      }),
      readBinding: () => f.owners.binding(nodeId),
      readAccessToken: f.owners.readAccessToken(nodeId),
      controlBinding: () => f.owners.binding(nodeId),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: edgeUserRoot,
        daemonId: "wait-edge",
        endpoint: path.join(f.root, "wait-edge.sock"),
      },
      ports: scheduleRuntimePorts(),
    });
    f.track(() => runtime.close());

    const replies: Record<string, unknown>[] = [];
    const server = createJsonRpcProtocolServer({
      host: {
        ...f.host,
        awaitRuntimeSessions: (_repo, payload, auth) =>
          runtime.run("repo.agentRuntime.sessions.await", payload, auth.connectionSignal),
      },
      build: { commit: null },
      authContext: { transportKind: "unix-socket" },
      sessionIndependentRead: () => true,
      emit: (response) => {
        if ("result" in response && response.result && typeof response.result === "object")
          replies.push(response.result as Record<string, unknown>);
      },
    });

    const hello = await server.handle({
      jsonrpc: "2.0",
      id: "hello-1",
      method: "protocol.hello",
      params: { protocolVersion: currentDaemonProtocolVersion },
    });
    assert.equal(hello && "result" in hello ? (hello.result as { ok?: unknown }).ok : false, true);

    const callPromise = server.handle({
      jsonrpc: "2.0",
      id: "wait-1",
      method: "repo.agentRuntime.sessions.await",
      params: {
        repo: { repoId },
        payload: { runtimeSessionIds: ["runtime-wait-1"], mode: "any" },
      },
    });

    const parkedState = await Promise.race([
      firstParked.promise.then(() => "parked" as const),
      callPromise.then((early) => ({ early })),
    ]);
    assert.equal(parkedState, "parked", `callPromise settled before parking: ${JSON.stringify(parkedState)}`);
    let retryPortBackoffCalls = 0;
    t.mock.method(Math, "random", () => {
      retryPortBackoffCalls += 1;
      return 0;
    });
    center.disconnectNode(nodeId);
    const raced = await Promise.race([
      secondParked.promise.then(() => "reconnected" as const),
      callPromise.then(() => "settled-early" as const),
    ]);
    if (raced === "reconnected") settleRuntime.resolve();
    const rpcResponse = await callPromise;
    const result =
      rpcResponse && "result" in rpcResponse && rpcResponse.result && typeof rpcResponse.result === "object"
        ? (rpcResponse.result as Record<string, unknown>)
        : replies[0];
    assert.ok(result, "protocol server must return a result");
    assert.notEqual(
      result.code,
      "bootstrap_failed",
      `wait must not exit with bootstrap_failed: ${JSON.stringify(result)}`,
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.outcome, "succeeded", JSON.stringify(result));
    assert.ok(awaitCalls >= 2, `expected reconnect onto reopened center, observed awaitCalls=${String(awaitCalls)}`);
    assert.ok(
      retryPortBackoffCalls >= 1,
      `expected reconnect backoff via single daemon-retry port, got ${String(retryPortBackoffCalls)}`,
    );
  },
);

test(
  "CH2.2: submitted-cut PR publication retries transient fetch failed and 502 errors via the single retry port while failing closed on 403",
  { timeout: 30_000 },
  async (t) => {
    const f = await fleetFixture(t, ["tasks"], [], "local");
    const taskId = "task-pr-transient-retry",
      head = "a".repeat(40);
    const configPath = path.join(f.repo, "harness", "harness.yaml");
    writeFileSync(
      configPath,
      `${readFileSync(configPath, "utf8")}\nsettings:\n  hosting:\n    provider: github\n    host: github.com\n`,
    );
    git(f.repo, "remote", "add", "origin", "https://github.com/acme/repo.git");

    let fetchCalls = 0,
      created = false;
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (!target.startsWith("https://api.github.com/")) return realFetch(url, init);
      fetchCalls += 1;
      if (fetchCalls === 1) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("Client network socket disconnected before secure TLS connection"), {
            code: "ECONNRESET",
          }),
        });
      }
      if (fetchCalls === 2) {
        return new Response("Bad Gateway", { status: 502 });
      }
      const method = init?.method ?? "GET";
      if (!target.includes("/pulls")) return Response.json({ default_branch: "main" });
      if (method === "GET")
        return Response.json(
          created ? [{ number: 4995, html_url: "https://github.com/acme/repo/pull/4995", head: { sha: head } }] : [],
        );
      created = true;
      return Response.json({ number: 4995, html_url: "https://github.com/acme/repo/pull/4995", head: { sha: head } });
    });

    const submission = {
      commitSha: head,
      completionClaim: "Transient PR retry delivery.",
      verificationNotes: ["Isolated test output."],
      residualRisks: [],
      knownGaps: [],
      deliverables: [],
      outputs: [],
      changedFiles: ["src/index.ts"],
      completionContract: {} as never,
    };

    let retryPortBackoffCalls = 0;
    t.mock.method(Math, "random", () => {
      retryPortBackoffCalls += 1;
      return 0;
    });

    const ok = await publishSubmittedCut({
      rootDir: f.repo,
      repoId: f.subject.repoId,
      taskId,
      taskTitle: "Transient PR retry",
      submission,
      instanceId: "edge-instance",
      prepareDaemonGitEnvironment: async () => ({ GH_TOKEN: "fixture-hosting-token" }),
    });
    assert.equal(ok, true);
    assert.equal(created, true);
    assert.ok(fetchCalls >= 5, `expected transient retries before GET/GET/POST, got fetchCalls=${String(fetchCalls)}`);
    assert.equal(retryPortBackoffCalls, 2, "transient PR retries must route through single daemon-retry port");

    let forbiddenCalls = 0;
    t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
      if (!String(url).startsWith("https://api.github.com/")) return realFetch(url, init);
      forbiddenCalls += 1;
      return new Response("Forbidden", { status: 403 });
    });
    await assert.rejects(
      publishSubmittedCut({
        rootDir: f.repo,
        repoId: f.subject.repoId,
        taskId,
        taskTitle: "Forbidden PR",
        submission,
        instanceId: "edge-instance",
        prepareDaemonGitEnvironment: async () => ({ GH_TOKEN: "fixture-hosting-token" }),
      }),
      /HTTP 403/u,
    );
    assert.equal(forbiddenCalls, 1, "non-retryable HTTP 403 must fail closed on first attempt");
    assert.equal(retryPortBackoffCalls, 2, "non-retryable HTTP 403 must not invoke retry backoff");
  },
);

test(
  "CH2.3: remote-edge task-push succeeds after declare-executor using the edge replica projection and current executor",
  { timeout: 120_000 },
  async (t) => {
    const installation = {
      installationId: "edge-push-install",
      kindId: "codex" as const,
      executablePath: process.platform === "win32" ? process.execPath : "/usr/bin/true",
      version: "1.0.0",
      observedAt: "2026-12-05T00:00:00.000Z",
    };
    const f = await fleetFixture(t, ["tasks", "agents"], [installation], "local", undefined, undefined, false);
    const { repoId, nodeId } = f.subject,
      taskId = "task-edge-push-after-declare",
      remote = path.join(f.root, "origin.git"),
      edgeRoot = path.join(f.root, "push-edge"),
      edgeUserRoot = path.join(f.root, "push-edge-user"),
      viewRoot = path.join(f.root, "push-edge-view");

    git(f.repo, "branch", "-M", "main");
    writeFileSync(path.join(f.repo, ".gitignore"), "/harness/\n/.harness/\n/.worktrees/\n");
    git(f.repo, "rm", "-r", "--cached", "--", "harness");
    git(f.repo, "add", ".gitignore");
    git(f.repo, "commit", "-qm", "test: ignored task ledger");
    git(f.repo, "init", "--bare", "-q", "--initial-branch=main", remote);
    git(f.repo, "remote", "add", "origin", pathToFileURL(remote).href);
    git(f.repo, "push", "-qu", "origin", "main");
    git(f.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    // Clone edge BEFORE creating the task on the center so the edge's local RepoCell event store
    // never sees the task — matching a post-migration remote-edge node.
    git(f.root, "clone", "-q", pathToFileURL(remote).href, edgeRoot);
    git(edgeRoot, "config", "user.name", "Fleet Test");
    git(edgeRoot, "config", "user.email", "fleet@example.invalid");

    await registerFixtureRuntimeInstance(f.host, repoId, localAuthFixture(), {
      instanceId: "center-gh-instance",
      name: "Center GH Instance",
      kindId: "codex",
      installationId: installation.installationId,
      providerId: "openai",
      models: ["gpt-5"],
      authMode: "subscription",
    });

    assert.equal(
      (
        await f.host.run(
          repoId,
          {
            kind: "agent-install",
            declaration: {
              schema: "agent-declaration/v1",
              id: "carbon-worker",
              name: "Carbon worker",
              instructions: "Implement and push.",
              role: "worker",
              runtimes: [{ type: "codex", model: "gpt-5" }],
            },
          },
          localAuthFixture(),
        )
      ).outcome,
      "applied",
    );
    const created = await f.host.run(
      repoId,
      { kind: "task-create", taskId, title: "Edge push after declare-executor", presetId: "standard-task" },
      f.auth,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFleetPublication(f.host, repoId, created.opId, f.auth);
    const packagePath = String(created.packagePath);
    await realizeTaskPlanFixture(f.repo, packagePath, (planPath) =>
      f.host.run(repoId, { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
    );

    const center = await f.center(),
      readAccessToken = f.owners.readAccessToken(nodeId),
      replica = {
        readAccessToken,
        port: center.port,
        ca: f.cert,
        nodeId,
        credential: "machine-secret",
        principalId: "person-owner",
        repoId,
        viewRoot,
        diskQuotaBytes: replicaQuota,
      },
      channel = {
        host: "127.0.0.1",
        port: center.port,
        caPath: f.certFile,
        nodeId,
        credential: "machine-secret",
        principalId: "person-owner",
        repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot: edgeRoot,
      };
    await catchUpReplica(replica);
    assert.equal(applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull").outcome, "applied");
    const sync = startResidentReplicaSync(replica);
    let syncClosed = false;
    const closeSync = async () => {
      if (syncClosed) return;
      syncClosed = true;
      await sync.close();
    };
    f.track(closeSync);

    const started = await runFleetEdgeTask(
      { payload: { ...channel, action: { kind: "task-start", taskId } } },
      readAccessToken,
    );
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    await catchUpReplica(replica);
    assert.equal(applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull").outcome, "applied");

    const workerRoot = path.join(edgeRoot, ".worktrees", taskId);
    git(edgeRoot, "worktree", "add", "-B", taskId, workerRoot, "main");
    git(workerRoot, "config", "user.name", "Fleet Test");
    git(workerRoot, "config", "user.email", "fleet@example.invalid");
    writeFileSync(path.join(workerRoot, "fix.ts"), "export const recovered = true;\n");
    git(workerRoot, "add", "fix.ts");
    git(workerRoot, "commit", "-qm", "fix: edge transient recovery");
    const frozen = git(workerRoot, "rev-parse", "HEAD").trim();

    for (const root of [f.repo, edgeRoot]) {
      const cfg = path.join(root, "harness", "harness.yaml"),
        raw = readFileSync(cfg, "utf8");
      writeFileSync(
        cfg,
        raw.includes("settings:\n")
          ? raw.replace("settings:\n", "settings:\n  hosting:\n    provider: github\n    host: github.com\n")
          : `${raw}\nsettings:\n  hosting:\n    provider: github\n    host: github.com\n`,
      );
    }
    writeFileSync(
      path.join(edgeRoot, "harness", packagePath, "closeout.md"),
      "## Summary\nEdge push recovery.\n## What Changed\n- Recovered push.\n## Verification\nTargeted test.\n## 摘要\n边缘推送恢复。\n## 验证\n定向测试。\n",
    );
    const submitted = await runFleetEdgeTask(
      { payload: { ...channel, action: { kind: "task-submit", taskId } } },
      readAccessToken,
    );
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));

    const submittedExecutionId = String(
      makeTaskEventReader({ repoId, rootDir: f.repo })
        .read()
        .events.findLast((event) => event.type === "execution_submitted" && event.taskId === taskId)?.payload.execution
        .executionId,
    );
    const declared = await f.host.run(
      repoId,
      {
        kind: "task-declare-executor",
        taskId,
        executionId: submittedExecutionId,
        agent: "carbon-worker",
        reason: "Declared external edge implementation.",
      },
      f.auth,
    );
    assert.equal(declared.outcome, "applied", JSON.stringify(declared));
    await waitForFleetPublication(f.host, repoId, declared.opId, f.auth);
    await catchUpReplica(replica);
    assert.equal(applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull").outcome, "applied");
    await closeSync();

    git(edgeRoot, "remote", "set-url", "origin", "https://github.com/acme/repo.git");
    git(edgeRoot, "config", `url.${pathToFileURL(remote).href}.insteadOf`, "https://github.com/acme/repo.git");

    mkdirSync(path.join(edgeUserRoot, "rbac"), { recursive: true });
    writeFileSync(
      path.join(edgeUserRoot, "rbac", "config.json"),
      JSON.stringify({ schema: "harness-managed-rbac/v1", mode: "external" }),
    );
    writeFleetEdgeConfig(edgeUserRoot, repoId, {
      host: "127.0.0.1",
      port: center.port,
      caPath: f.certFile,
      nodeId,
      credential: "machine-secret",
      repoId,
      viewRoot,
      quotaBytes: replicaQuota,
    });
    registerBootstrappedDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId,
      userRoot: edgeUserRoot,
      mode: "remote-edge",
      createConvenienceLinks: false,
    });
    managedRbacSessionStore(edgeUserRoot, `${f.owners.url}/realms/harness`, "harness").write(
      JSON.stringify({
        schema: "harness-oidc-session/v3",
        issuer: `${f.owners.url}/realms/harness`,
        accessToken: `device-token-${nodeId}`,
        subject: "person-owner",
        personId: "person-owner",
        expiresAt: Date.now() + 3_600_000,
        roles: [],
        loginTarget: edgeRoot,
        authority: { url: f.owners.url, realm: "harness" },
      }),
    );
    await createIdentitySession(edgeUserRoot, {
      fetch: f.owners.keycloak.fetch,
      loginAuthority: async () => ({
        url: f.owners.url,
        realm: "harness",
        clientId: `harness-node-${nodeId}`,
      }),
    }).status(edgeRoot);

    const secrets = new Map<string, string>([["credential:v1:edge-gh", "edge-hosting-token-fixture"]]);
    const edgeHost = await openDaemonHost({
      daemonId: "push-edge-daemon",
      userRoot: edgeUserRoot,
      oidc: createIdentitySession(edgeUserRoot, { fetch: f.owners.keycloak.fetch }),
      runtimeDiscover: () => [installation],
      runtimeCredentialPort: {
        issue: () => "credential:v1:edge-gh",
        store: async (ref, secret) => {
          secrets.set(ref, secret);
        },
        resolve: async (ref) => {
          const secret = secrets.get(ref);
          if (!secret) throw new Error(`missing credential ${ref}`);
          return secret;
        },
        remove: async (ref) => {
          secrets.delete(ref);
        },
      },
    });
    let edgeClosed = false;
    const closeEdge = async () => {
      if (edgeClosed) return;
      edgeClosed = true;
      await edgeHost.close();
    };
    f.track(closeEdge);
    try {
      await edgeHost.attachmentsSettled();
      const localAuth = localAuthFixture();
      await edgeHost.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "edge-gh-instance",
          name: "Edge GH Instance",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["gpt-5"],
          authMode: "subscription",
        },
        localAuth,
      );
      await edgeHost.runtimeInstance(
        "daemon.runtimeInstance.hostingCredential.set",
        {
          instanceId: "edge-gh-instance",
          repoId,
          provider: "github",
          credentialRef: "credential:v1:edge-gh",
        },
        localAuth,
      );

      let prCreated = false;
      const realFetch = globalThis.fetch;
      t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (!target.startsWith("https://api.github.com/")) return realFetch(url, init);
        const method = init?.method ?? "GET";
        if (!target.includes("/pulls")) return Response.json({ default_branch: "main" });
        if (method === "GET")
          return Response.json(
            prCreated ? [{ number: 95, html_url: "https://github.com/acme/repo/pull/95", head: { sha: frozen } }] : [],
          );
        prCreated = true;
        return Response.json({ number: 95, html_url: "https://github.com/acme/repo/pull/95", head: { sha: frozen } });
      });

      const operatorPush = await edgeHost.run(repoId, { kind: "task-push", taskId }, localAuth);
      assert.equal(operatorPush.outcome, "applied", JSON.stringify(operatorPush));
      assert.equal(prCreated, true);
      assert.match(
        String(operatorPush.evidence ?? operatorPush.summary),
        /https:\/\/github\.com\/acme\/repo\/pull\/95/u,
      );

      const executorPush = await edgeHost.run(
        repoId,
        { kind: "task-push", taskId, executor: { kind: "agent", id: "carbon-worker" } },
        localAuth,
      );
      assert.equal(executorPush.outcome, "applied", JSON.stringify(executorPush));

      // Negative control: a non-matching agent claim is still rejected fail-closed.
      const mismatchedExecutorPush = await edgeHost.run(
        repoId,
        { kind: "task-push", taskId, executor: { kind: "agent", id: "unrelated-worker" } },
        localAuth,
      );
      assert.equal(mismatchedExecutorPush.outcome, "op_rejected", JSON.stringify(mismatchedExecutorPush));
      assert.equal(mismatchedExecutorPush.code, "executor_binding_invalid", JSON.stringify(mismatchedExecutorPush));

      // Even after the local worktree directory is removed, task-push still updates the PR when
      // refs/remotes/origin/<taskId> already matches the frozen submitted commitSha.
      git(edgeRoot, "worktree", "remove", "--force", workerRoot);
      const remoteRefPush = await edgeHost.run(
        repoId,
        { kind: "task-push", taskId, executor: { kind: "agent", id: "carbon-worker" } },
        localAuth,
      );
      assert.equal(remoteRefPush.outcome, "applied", JSON.stringify(remoteRefPush));
    } finally {
      await closeEdge();
    }
  },
);

test(
  "CH2.4: runtime archive upload queues when node bulkTransfers budget (limit=2) is exhausted instead of losing the archive",
  { timeout: 60_000 },
  async (t) => {
    const installation = {
      installationId: definition.installationId,
      kindId: definition.kindId,
      executablePath: process.platform === "win32" ? process.execPath : "/usr/bin/true",
      version: "1.0.0",
      observedAt: "2026-12-05T00:00:00.000Z",
    };
    const f = await fleetFixture(t, ["tasks/task-fleet-fleet", "agents"], [installation], "local");
    const { repoId, nodeId, taskId } = f.subject;
    await registerFixtureRuntimeInstance(f.host, repoId, localAuthFixture(), {
      instanceId: definition.instanceId,
      name: "Archive Edge Codex",
      kindId: definition.kindId,
      installationId: installation.installationId,
      providerId: definition.providerId,
      models: [definition.model],
      authMode: definition.authMode,
    });

    const archiveReceived = Promise.withResolvers<string>();
    const archiveDispatchIds: string[] = [];
    let failFirstCenterArchiveWithBusy = true;
    const center = await f.hold(
      listenFleetTls({
        host: {
          ...f.host,
          runtimeIngress: async (targetRepoId, ingress, auth) => {
            if (ingress.kind === "archive") {
              archiveDispatchIds.push(ingress.archive.dispatchId);
              if (failFirstCenterArchiveWithBusy) {
                failFirstCenterArchiveWithBusy = false;
                throw new FleetFault(
                  "busy",
                  "node bulkTransfers budget exhausted (required=1, used=2, limit=2, available=0).",
                  true,
                );
              }
            }
            const receipt = await f.host.runtimeIngress(targetRepoId, ingress, auth);
            if (ingress.kind === "archive") {
              f.runtimeArchiveReceipts.push(receipt);
              archiveReceived.resolve(ingress.archive.dispatchId);
            }
            return receipt;
          },
        },
        ...f.writerOptions,
        stateRoot: f.stateRoot,
        key: f.key,
        cert: f.cert,
        replicaDiskQuotaBytes: replicaQuota,
        authenticate: (candidateNodeId, credential) => candidateNodeId === nodeId && credential === "machine-secret",
        nodeOwner: f.owners.nodeOwner,
        verifyHuman: f.owners.verifyHuman,
      }),
    );

    const edgeRoot = path.join(f.root, "archive-edge"),
      viewRoot = path.join(f.root, "archive-edge-view");
    git(f.root, "clone", "-q", f.repo, edgeRoot);
    git(edgeRoot, "config", "user.name", "Fleet Test");
    git(edgeRoot, "config", "user.email", "fleet@example.invalid");
    const replica = {
      readAccessToken: f.owners.readAccessToken(nodeId),
      port: center.port,
      ca: f.cert,
      servername: "localhost",
      nodeId,
      credential: "machine-secret",
      principalId: "person-owner",
      repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    };
    await catchUpReplica(replica);
    assert.equal(applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull").outcome, "applied");
    const sync = startResidentReplicaSync(replica);
    f.track(() => sync.close());

    // Prepare a mock peer server capable of parking all 2 node.bulkTransfers slots on edgeCommandResourceBudget.
    let activeHolders = 0;
    const bothHoldersActive = Promise.withResolvers<void>();
    const releaseHolders = Promise.withResolvers<void>();
    const holderSockets = new Set<TLSSocket>();
    const holderServer = createTlsServer({ key: f.key, cert: f.cert }, (socket) => {
      holderSockets.add(socket);
      socket.once("close", () => holderSockets.delete(socket));
      let buffer = "",
        stage: "hello" | "request" = "hello";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line.trim()) continue;
          const frame = JSON.parse(line) as { readonly messageId: string };
          if (stage === "hello") {
            stage = "request";
            socket.write(
              `${JSON.stringify({
                schema: "fleet.session.ready/v1",
                messageId: "ready",
                inReplyTo: frame.messageId,
                sessionId: "hold-session",
                maxFrameBytes: FLEET_FRAME_BYTES,
                chunkBytes: FLEET_CHUNK_BYTES,
              })}\n`,
            );
          } else {
            socket.write(
              `${JSON.stringify({
                schema: "fleet.transfer.begin/v1",
                messageId: `hold_${String(++activeHolders)}`,
                correlationId: frame.messageId,
                direction: "response",
                repoId,
                totalBytes: FLEET_FRAME_BYTES + 1024,
                sha256: "0".repeat(64),
              })}\n`,
            );
            if (activeHolders === 2) bothHoldersActive.resolve();
            void releaseHolders.promise.then(() => {
              socket.destroy();
            });
          }
        }
      });
    });
    holderServer.listen(0, "127.0.0.1");
    await once(holderServer, "listening");
    f.track(
      () =>
        new Promise<void>((resolve) => {
          releaseHolders.resolve();
          if (!holderServer.listening) {
            resolve();
            return;
          }
          holderServer.close(() => resolve());
          for (const socket of holderSockets) socket.destroy();
        }),
    );
    const holderPort = (holderServer.address() as { port: number }).port;

    let finishProcess: (() => void) | undefined;
    let archivePhase = false;
    let archiveTokenCalls = 0;
    const baseReadAccessToken = f.owners.readAccessToken(nodeId);
    const processStarted = Promise.withResolvers<void>();
    // Produce > FLEET_FRAME_BYTES (96 KiB) so fleet.runtime.archive/v1 requires a multi-chunk bulk transfer.
    const largeSummary = `Archive payload ${"x".repeat(FLEET_FRAME_BYTES + 8_192)}`;

    const runtime = openFleetEdgeRuntime({
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: f.certFile,
        servername: "localhost",
        nodeId,
        credential: "machine-secret",
        repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot: edgeRoot,
      }),
      readBinding: () => f.owners.binding(nodeId),
      readAccessToken: async (rejected) => {
        const token = await baseReadAccessToken(rejected);
        // Call 1 during archivePhase is fleet.repo.metadata.get/v1 (<96 KiB); call 2 is
        // send(fleet.runtime.archive/v1) (>96 KiB), right before encodeFleetFrames calls budget.acquire.
        if (archivePhase && ++archiveTokenCalls === 2) {
          setImmediate(() => {
            releaseHolders.resolve();
          });
        }
        return token;
      },
      controlBinding: () => f.owners.binding(nodeId),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(f.root, "archive-edge-user"),
        daemonId: "archive-edge",
        endpoint: path.join(f.root, "archive-edge.sock"),
      },
      ports: scheduleRuntimePorts(),
      launch: (_prepared, persistence) => {
        let emitOutput: ((chunk: string) => void) | undefined;
        const pid = syntheticStoppedPid();
        return {
          pid,
          onOutput: (listener) => {
            emitOutput = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (exit) => {
            finishProcess = () => {
              emitOutput?.(
                `${JSON.stringify({ type: "thread.started", thread_id: "archive-session" })}\n` +
                  `${JSON.stringify({ type: "item.completed", item: { id: "msg", type: "agent_message", text: largeSummary } })}\n` +
                  `${JSON.stringify({ type: "turn.completed" })}\n`,
              );
              recordStoppedFixtureContainment(persistence, pid);
              exit(0);
            };
            processStarted.resolve();
          },
          terminate: () => undefined,
        };
      },
    });
    f.track(() => runtime.close());

    const spawned = await runtime.run("repo.agentRuntime.spawn", {
      taskId,
      runtimeInstanceId: definition.instanceId,
      prompt: "Run large archive test.",
      dispatchKey: "archive-budget-queue-test",
    });
    assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
    const runtimeSessionId = String(spawned.runtimeSessionId);
    await processStarted.promise;

    let holderSettledAfterActive = false;
    const holderReads = [1, 2].map(() =>
      readFleetOperationalClient({
        host: "127.0.0.1",
        port: holderPort,
        ca: f.cert,
        servername: "localhost",
        nodeId,
        credential: "machine-secret",
        repoId,
        method: "repo.agentRuntime.sessions.await",
        payload: { runtimeSessionIds: ["hold"] },
      }).catch((error: unknown) => {
        if (!holderSettledAfterActive) bothHoldersActive.reject(error);
      }),
    );
    await bothHoldersActive.promise;
    holderSettledAfterActive = true;

    // Trigger worker exit while BOTH node.bulkTransfers slots are held on edgeCommandResourceBudget!
    let retryPortBackoffCalls = 0;
    t.mock.method(Math, "random", () => {
      retryPortBackoffCalls += 1;
      return 0;
    });
    archivePhase = true;
    finishProcess!();
    const awaiting = f.host.awaitRuntimeSessions(
      repoId,
      { runtimeSessionIds: [runtimeSessionId] },
      { ...f.auth, connectionSignal: t.signal },
    );

    const settled = await awaiting;
    await Promise.all(holderReads);
    const sessionActivity = (settled.session as { readonly activity?: Record<string, unknown> } | undefined)?.activity;
    assert.equal(
      settled.outcome ?? sessionActivity?.outcome,
      "stopped",
      `archive exhaustion must queue and settle cleanly without runtime_archive_failed: ${JSON.stringify(settled)}`,
    );
    assert.equal(sessionActivity?.reasonCode, undefined, JSON.stringify(settled));
    assert.ok(String((settled.result as { readonly text?: unknown } | undefined)?.text).startsWith(largeSummary));
    const archivedDispatchId = await archiveReceived.promise;
    assert.equal(archivedDispatchId, String(spawned.dispatchId));
    assert.equal(f.runtimeArchiveReceipts.length, 1, "archive must be persisted on center without loss");
    assert.equal(f.runtimeArchiveReceipts[0]?.outcome, "applied", JSON.stringify(f.runtimeArchiveReceipts[0]));
    assert.ok(
      archiveDispatchIds.length >= 2,
      `expected retry after center busy fault, got attempts=${JSON.stringify(archiveDispatchIds)}`,
    );
    assert.equal(new Set(archiveDispatchIds).size, 1, "archive retries must target the single dispatch");
    assert.ok(
      retryPortBackoffCalls >= 1,
      `expected archive retry backoff via single daemon-retry port, got ${String(retryPortBackoffCalls)}`,
    );
  },
);

const causalContextTimeoutMs = process.platform === "win32" ? 180_000 : 60_000;

test(
  "remote-edge dispatch serves causal context from the newly confirmed replica cut",
  { timeout: causalContextTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t, ["tasks/task-fleet-fleet"], [], "local", "# English\n# 中文\n");
    t.after(() => fixture.close());
    const center = await fixture.center(),
      edgeRoot = path.join(fixture.root, "causal-edge"),
      edgeUserRoot = path.join(fixture.root, "causal-edge-user"),
      viewRoot = path.join(fixture.root, "causal-edge-view"),
      uid = process.getuid?.() ?? 0,
      localAuth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
      } as const;
    fixture.owners.signIn(edgeUserRoot, fixture.subject.nodeId, edgeRoot);
    mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
    initRepo(edgeRoot);
    writeFileSync(
      path.join(edgeRoot, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: causal-edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    git(edgeRoot, "add", "harness");
    git(edgeRoot, "commit", "-qm", "edge harness");
    const catchUp = () =>
      catchUpReplica({
        readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
        port: center.port,
        ca: fixture.cert,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        diskQuotaBytes: replicaQuota,
      });
    await catchUp();
    applyFleetMirrorCut(viewRoot, fixture.subject.repoId, edgeRoot, "pull");
    const vertical = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "vertical-declaration-migrate" },
      localAuthFixture(),
    );
    assert.ok(vertical.outcome === "applied" || vertical.outcome === "no_changes", JSON.stringify(vertical));
    if (vertical.outcome === "applied")
      await waitForFleetPublication(fixture.host, fixture.subject.repoId, vertical.opId, localAuthFixture());
    const parent = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-create", taskId: "task_edge_parent", title: "Edge Work" },
      localAuthFixture(),
    );
    assert.equal(parent.outcome, "applied", JSON.stringify(parent));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, parent.opId, localAuthFixture());
    const parentPackage = String((parent as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(
      fixture.repo,
      parentPackage,
      (planPath) =>
        fixture.host.run(fixture.subject.repoId, { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
      "Edge Work",
    );
    const parentPlan = `${parentPackage}/task_plan.md`;
    const parentFile = path.join(fixture.repo, "harness", parentPlan);
    writeFileSync(
      parentFile,
      readFileSync(parentFile, "utf8").replace(
        "## Constraints",
        "## Constraints\n\nEdge must not publish without acceptance.",
      ),
    );
    const savedParent = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "doc-submit", paths: [parentPlan] },
      localAuthFixture(),
    );
    assert.equal(savedParent.outcome, "applied", JSON.stringify(savedParent));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, savedParent.opId, localAuthFixture());
    const moved = await fixture.host.run(
      fixture.subject.repoId,
      {
        kind: "task-amend",
        taskId: fixture.subject.taskId,
        patches: [{ field: "parentTaskId", value: "task_edge_parent" }],
      },
      localAuthFixture(),
    );
    assert.equal(moved.outcome, "applied", JSON.stringify(moved));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, moved.opId, localAuthFixture());
    const proposed = await fixture.host.run(
        fixture.subject.repoId,
        {
          kind: "decision-propose",
          jsonInput: JSON.stringify({
            title: "CENTERFRESH-ZQ decision",
            question: "Does the edge see post-pull center context?",
            riskTier: "low",
            urgency: "low",
            vertical: "software/coding",
            preset: "standard-task",
            decisionClass: "ordinary",
            appliesTo: { modules: ["daemon"], productLines: [] },
            chosen: [{ id: "CH1", text: "Serve the center cut over fleet reads", rationale: "Edge mirrors lag." }],
            rejected: [{ id: "RJ1", text: "Summarize the mirror", whyNot: "Stale markdown is not canonical." }],
            claims: [{ id: "C1", text: "Mirrors trail the center cut.", loadBearing: true }],
            fulfillments: [],
          }),
          body: "# CENTERFRESH-ZQ decision\n\nServe the center cut.\n",
        },
        localAuthFixture(),
      ),
      decisionId = String(evidence(proposed).decisionId);
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, proposed.opId, localAuthFixture());
    const fact = await fixture.host.run(
      fixture.subject.repoId,
      {
        kind: "fact-record",
        factId: "F-C1EDFACE",
        statement: "CENTERFRESH-ZQ evidence recorded post-pull.",
        evidenceSource: "packages/daemon/src/daemon-host/fleet-edge-runtime.ts",
        confidence: "high",
        memoryClass: "semantic",
      },
      localAuthFixture(),
    );
    assert.equal(fact.outcome, "applied", JSON.stringify(fact));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, fact.opId, localAuthFixture());
    for (const [sourceRef, targetRef, relationType] of [
      [`decision/${decisionId}/CH1`, `task/${fixture.subject.taskId}`, "derives"],
      [`decision/${decisionId}/C1`, "fact/F-C1EDFACE", "evidenced-by"],
    ] as const) {
      const related = await fixture.host.run(
        fixture.subject.repoId,
        { kind: "relation-relate", sourceRef, targetRef, relationType, rationale: "Fixture edge.", expectedVersion: 0 },
        localAuthFixture(),
      );
      assert.equal(related.outcome, "applied", JSON.stringify(related));
      await waitForFleetPublication(fixture.host, fixture.subject.repoId, related.opId, localAuthFixture());
    }
    const proposedContext = await fixture.host.read(
      fixture.subject.repoId,
      "repo.tasks.runtimeContext.read",
      { taskId: fixture.subject.taskId },
      fixture.auth,
    );
    assert.ok(!proposedContext.causalContext?.includes("# 本任务授权范围"));
    const accepted = await fixture.host.run(
      fixture.subject.repoId,
      {
        kind: "decision-accept",
        decisionId,
        rationale: "Adopt the current center dispatch contract.",
        judgmentOnlyRationale: "Human approval of the fixture contract.",
        consentBy: "person-owner",
        consentAt: "2026-10-10T00:00:00.000Z",
        consentChannel: "chat",
      },
      localAuthFixture(),
    );
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, accepted.opId, localAuthFixture());

    const packagedPeer = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-create", taskId: "task_edge_peer", title: "Concurrent packaged peer" },
      localAuthFixture(),
    );
    assert.equal(packagedPeer.outcome, "applied", JSON.stringify(packagedPeer));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, packagedPeer.opId, localAuthFixture());
    await realizeTaskPlanFixture(
      fixture.repo,
      String((packagedPeer as Record<string, unknown>).packagePath),
      (planPath) =>
        fixture.host.run(fixture.subject.repoId, { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
      "Concurrent packaged peer",
    );
    const peerStarted = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-start", taskId: "task_edge_peer", executionId: "execution-edge-peer" },
      localAuthFixture(),
    );
    assert.equal(peerStarted.outcome, "applied", JSON.stringify(peerStarted));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, peerStarted.opId, localAuthFixture());

    registerBootstrappedDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId: fixture.subject.repoId,
      mode: "remote-edge",
      userRoot: edgeUserRoot,
      createConvenienceLinks: false,
    });
    const runtimeDefinition: AgentDefinitionSnapshot = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "causal-edge-codex",
        installationId: "causal-edge-installation",
        kindId: "codex",
        providerId: "openai",
        model: "causal-edge-model",
        reasoningEffort: "high",
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      },
      runtimeInstallation: RuntimeInstallationWitness = {
        installationId: runtimeDefinition.installationId,
        kindId: runtimeDefinition.kindId,
        executablePath: probeSuccessExecutable(fixture.root),
        version: "1.0.0",
        observedAt: "2026-08-23T00:00:00.000Z",
      },
      launchedPrompts: string[] = [];
    const edgeHost = await openDaemonHost({
      daemonId: "fleet-causal-edge",
      userRoot: edgeUserRoot,
      runtimeDiscover: () => [runtimeInstallation],
      runtimeLaunch: (prepared, persistence) => {
        launchedPrompts.push(prepared.prompt);
        const runtime = runtimeProcessFixture(t, persistence);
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
            queueMicrotask(() => {
              output?.(
                `${JSON.stringify({ type: "thread.started", thread_id: "causal-edge-provider" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "edge done" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
              );
              exit?.(0);
            });
          },
        };
      },
    });
    fixture.track(() => edgeHost.close());
    await edgeHost.attachmentsSettled();
    await registerFixtureRuntimeInstance(
      edgeHost,
      fixture.subject.repoId,
      localAuth,
      {
        instanceId: runtimeDefinition.instanceId,
        name: "Causal Edge Codex",
        kindId: runtimeDefinition.kindId,
        installationId: runtimeDefinition.installationId,
        providerId: runtimeDefinition.providerId,
        models: [runtimeDefinition.model],
        codex: { reasoningEffort: runtimeDefinition.reasoningEffort },
        authMode: runtimeDefinition.authMode,
      },
      { allowHost: fixture.host },
    );
    await catchUp();
    writeFleetEdgeConfig(edgeUserRoot, fixture.subject.repoId, {
      host: "127.0.0.1",
      port: center.port,
      caPath: fixture.certFile,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      quotaBytes: replicaQuota,
    });
    fixture.owners.signIn(edgeUserRoot, fixture.subject.nodeId, edgeRoot);
    const resident = startResidentReplicaSync({
      hostname: "127.0.0.1",
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    fixture.track(resident.close);
    const causalBlock = (prompt: string) => /^<task-context[^>]*>[\s\S]*?<\/task-context>/mu.exec(prompt)?.[0] ?? null;
    const explicit = await edgeHost.fleet.edgeRuntime(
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
          prompt: "Explicit edge mission.",
          taskId: fixture.subject.taskId,
          dispatchKey: "causal-edge-explicit",
        },
      },
      localAuth,
    );
    assert.equal(explicit.outcome, "applied", JSON.stringify(explicit));
    const explicitPrompt = launchedPrompts.at(-1);
    assert.ok(explicitPrompt !== undefined, "the provider launch captured no prompt");
    assert.doesNotMatch(explicitPrompt, /ha (?:graph|work show|task create)/u);
    assert.ok(explicitPrompt.includes(`ha task read-set ${fixture.subject.taskId}`));
    assert.match(explicitPrompt, /task_plan\.md 全文与 <task-context> 已注入上面的 mission，不必再读文件/u);
    assert.doesNotMatch(explicitPrompt, /Read task_plan\.md in that package/u);
    assert.match(explicitPrompt, /# Fleet\n/u, "the mirrored plan body rides the edge mission verbatim");
    assert.match(explicitPrompt, /Exercise the fixture's task lifecycle through canonical repository commands\./u);
    assert.match(explicitPrompt, /# Living Deliverable Protocol/u);
    assert.match(explicitPrompt, /最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实/u);
    assert.match(explicitPrompt, /资料不足[\s\S]*owner/u);
    assert.ok(explicitPrompt.endsWith("Explicit edge mission."));
    const explicitBlock = causalBlock(explicitPrompt);
    assert.ok(explicitBlock !== null, `no causal block in remote-edge prompt:\n${explicitPrompt}`);
    assert.match(explicitBlock, /CENTERFRESH-ZQ decision/u);
    assert.match(explicitPrompt, /# 本任务授权范围/u);
    assert.match(explicitPrompt, /Edge must not publish without acceptance\./u);
    const parentVersion = /task\/task_edge_parent — [^\n]+revision=(\d+); sha256=([a-f0-9]{64})/u.exec(explicitPrompt);
    assert.ok(parentVersion);
    assert.ok(explicitPrompt.includes(`decision/${decisionId}/CH1; state=in_effect`));
    assert.match(explicitBlock, /CENTERFRESH-ZQ evidence recorded post-pull\./u);
    assert.match(explicitBlock, /<refs>[^<]/u);
    assert.doesNotMatch(explicitBlock, /ha graph/u, "the bare graph command word left the refs tail");
    assert.ok(
      Buffer.byteLength(explicitBlock, "utf8") <= CAUSAL_CONTEXT_MAX_BYTES,
      `causal block is ${Buffer.byteLength(explicitBlock, "utf8")} bytes`,
    );
    const outcomeOf = async (runtimeSessionId: unknown) =>
      (
        await fixture.host.read(
          fixture.subject.repoId,
          "repo.agentRuntime.sessions.read",
          { runtimeSessionId },
          fixture.auth,
        )
      ).session.activity.outcome;
    await fixture.host.awaitRuntimeSessions(
      fixture.subject.repoId,
      { runtimeSessionIds: [String(explicit.runtimeSessionId)] },
      { ...fixture.auth, connectionSignal: t.signal },
    );
    assert.equal(await outcomeOf(explicit.runtimeSessionId), "stopped", JSON.stringify(fixture.runtimeArchiveReceipts));
    const reclaimed = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-start", taskId: fixture.subject.taskId, executionId: fixture.subject.executionId },
      fixture.auth,
    );
    assert.equal(reclaimed.outcome, "applied", JSON.stringify(reclaimed));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, reclaimed.opId, fixture.auth);
    await catchUp();
    const taskBound = await edgeHost.fleet.edgeRuntime(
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
          taskId: fixture.subject.taskId,
          dispatchKey: "causal-edge-task-bound",
        },
      },
      localAuth,
    );
    assert.equal(taskBound.outcome, "applied", JSON.stringify(taskBound));
    const taskBoundPrompt = launchedPrompts.at(-1) ?? "";
    assert.match(taskBoundPrompt, /最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实/u);
    assert.doesNotMatch(taskBoundPrompt, /ha (?:graph|work show|task create)/u);
    assert.ok(taskBoundPrompt.includes(`ha task read-set ${fixture.subject.taskId}`));
    assert.match(taskBoundPrompt, /# Fleet\n/u, "the task-bound edge mission inlines the mirrored plan too");
    assert.match(taskBoundPrompt, /资料不足[\s\S]*owner/u);
    const taskBoundBlock = causalBlock(taskBoundPrompt);
    assert.ok(taskBoundBlock !== null, "task-bound remote-edge dispatch lost the causal block");
    assert.match(taskBoundBlock, /CENTERFRESH-ZQ decision/u);
    assert.match(taskBoundPrompt, /# 本任务授权范围/u);
    assert.match(taskBoundPrompt, /Edge must not publish without acceptance\./u);
    assert.ok(taskBoundPrompt.includes(`revision=${parentVersion[1]}; sha256=${parentVersion[2]}`));
    assert.ok(taskBoundPrompt.includes(`decision/${decisionId}/CH1; state=in_effect`));
    await fixture.host.awaitRuntimeSessions(
      fixture.subject.repoId,
      { runtimeSessionIds: [String(taskBound.runtimeSessionId)] },
      { ...fixture.auth, connectionSignal: t.signal },
    );
    assert.notEqual(await outcomeOf(taskBound.runtimeSessionId), null, "the center published the terminal outcome");
    const superseded = await fixture.host.run(
      fixture.subject.repoId,
      {
        kind: "decision-transition",
        decisionId,
        targetState: "superseded",
      },
      localAuthFixture(),
    );
    assert.equal(superseded.outcome, "applied", JSON.stringify(superseded));
    const nextContext = await fixture.host.read(
      fixture.subject.repoId,
      "repo.tasks.runtimeContext.read",
      { taskId: fixture.subject.taskId },
      fixture.auth,
    );
    assert.ok(
      !nextContext.causalContext?.includes("# 本任务授权范围"),
      "supersede removes the grant from the next center serving cut",
    );
  },
);

for (const probe of [
  { name: "task absent", code: "task_read_failed", message: /Task context is unavailable/u },
  { name: "package absent", code: "runtime_task_package_unavailable", message: /exactly one/u },
  { name: "index drifted", code: "runtime_instance_not_found", message: /unavailable-instance/u },
  { name: "plan missing", code: "runtime_instance_not_found", message: /unavailable-instance/u },
  {
    name: "plan unreadable",
    code: "runtime_task_package_unavailable",
    message: /has no readable mirrored task plan/u,
  },
  { name: "mission absent", code: "runtime_mission_unavailable", message: /no current mirrored mission/u },
  { name: "mission missing", code: "runtime_instance_not_found", message: /unavailable-instance/u },
  { name: "mission unreadable", code: "runtime_mission_unavailable", message: /mission probe is unreadable/u },
  { name: "mission empty", code: "runtime_mission_unavailable", message: /is empty/u },
  {
    name: "contract unreadable",
    code: "runtime_task_package_unavailable",
    message: /readable mirrored task contract/u,
  },
  { name: "contract drifted", code: "runtime_instance_not_found", message: /unavailable-instance/u },
]) {
  const verb = probe.name.endsWith("missing") || probe.name.endsWith("drifted") ? "refreshes" : "rejects";
  test(`edge task context ${verb} ${probe.name}`, { timeout: causalContextTimeoutMs }, async (t) => {
    const fixture = await fleetFixture(t, ["tasks/task-fleet-fleet"], [], "local", "# English\n# 中文\n");
    t.after(() => fixture.close());
    const missionLogical = "tasks/task-fleet-fleet/artifacts/missions/probe.md";
    mkdirSync(path.join(fixture.repo, "harness/tasks/task-fleet-fleet/artifacts/missions"), { recursive: true });
    writeFileSync(path.join(fixture.repo, "harness", missionLogical), "Run the probe.\n");
    const published = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "doc-submit", paths: [missionLogical] },
      localAuthFixture(),
    );
    assert.equal(published.outcome, "applied", JSON.stringify(published));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, published.opId, localAuthFixture());
    const center = await fixture.center(),
      workspaceRoot = path.join(fixture.root, "counterexample-edge"),
      viewRoot = path.join(fixture.root, "counterexample-view");
    mkdirSync(path.join(workspaceRoot, "harness"), { recursive: true });
    writeFileSync(
      path.join(workspaceRoot, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: counterexample-edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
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
    const resident = startResidentReplicaSync({
      hostname: "127.0.0.1",
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    fixture.track(resident.close);
    applyFleetMirrorCut(viewRoot, fixture.subject.repoId, workspaceRoot, "pull");
    const packageRoot = path.join(workspaceRoot, "harness/tasks/task-fleet-fleet"),
      indexPath = path.join(packageRoot, "INDEX.md"),
      missionPath = path.join(packageRoot, "artifacts/missions/probe.md"),
      contractPath = path.join(packageRoot, "task-contract.json"),
      canonicalIndex = readFileSync(indexPath, "utf8"),
      canonicalContract = readFileSync(contractPath, "utf8");
    assert.match(readFileSync(path.join(packageRoot, "task_plan.md"), "utf8"), /Fleet/u);
    assert.equal(readFileSync(missionPath, "utf8"), "Run the probe.\n");
    if (probe.name === "package absent") {
      rmSync(indexPath);
      mkdirSync(indexPath);
    }
    if (probe.name === "index drifted") writeFileSync(indexPath, "task_id: another-task\n");
    if (probe.name === "plan missing" || probe.name === "plan unreadable") {
      rmSync(path.join(packageRoot, "task_plan.md"));
      if (probe.name === "plan unreadable") mkdirSync(path.join(packageRoot, "task_plan.md"));
    }
    if (probe.name === "mission missing" || probe.name === "mission unreadable") {
      rmSync(missionPath);
      if (probe.name === "mission unreadable") mkdirSync(missionPath);
    }
    if (probe.name === "mission empty") writeFileSync(missionPath, " \n");
    if (probe.name === "contract unreadable") {
      rmSync(contractPath);
      mkdirSync(contractPath);
    }
    if (probe.name === "contract drifted") writeFileSync(contractPath, "{");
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
        userRoot: path.join(fixture.root, "counterexample-user"),
        daemonId: "counterexample-edge",
        endpoint: path.join(fixture.root, "counterexample.sock"),
      },
      ports: {
        runtimeInstances: () => [],
        prepareDaemonGitEnvironment: async () => null,
        prepareRuntimeLaunch: async () => {
          throw new Error("rejected mirror must never launch");
        },
      },
    });
    fixture.track(() => runtime.close());
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        taskId: probe.name === "task absent" ? "task-other" : fixture.subject.taskId,
        missionName: probe.name === "mission absent" ? "missing" : "probe",
        runtimeInstanceId: "unavailable-instance",
        cwd: { scope: "repo-root" },
        dispatchKey: "mirror-probe",
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, probe.code, (error as Error).stack);
        assert.match((error as Error).message, probe.message);
        if (probe.name === "package absent") assert.equal(lstatSync(indexPath).isDirectory(), true);
        if (probe.name === "index drifted") assert.equal(readFileSync(indexPath, "utf8"), canonicalIndex);
        if (probe.name === "plan missing")
          assert.match(readFileSync(path.join(packageRoot, "task_plan.md"), "utf8"), /Fleet/u);
        if (probe.name === "mission missing") assert.equal(readFileSync(missionPath, "utf8"), "Run the probe.\n");
        if (probe.name === "contract unreadable") assert.equal(lstatSync(contractPath).isDirectory(), true);
        if (probe.name === "contract drifted") assert.equal(readFileSync(contractPath, "utf8"), canonicalContract);
        return true;
      },
    );
    if (probe.name === "contract drifted") {
      writeFileSync(contractPath, JSON.stringify({ documents: [] }));
      await assert.rejects(
        runtime.run("repo.agentRuntime.spawn", {
          taskId: fixture.subject.taskId,
          missionName: "probe",
          runtimeInstanceId: "unavailable-instance",
          cwd: { scope: "repo-root" },
          dispatchKey: "mirror-probe-unresolved-drift",
        }),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, "runtime_instance_not_found", (error as Error).stack);
          assert.match((error as Error).message, /unavailable-instance/u);
          assert.equal(readFileSync(contractPath, "utf8"), canonicalContract);
          return true;
        },
      );
    }
  });
}

test("edge task context rejects unhealed corrupt or unresolved mirrored task contracts", () => {
  const createError = (code: string, message: string) => Object.assign(new Error(message), { code });
  for (const probe of [
    { name: "contract missing", body: null, message: /readable mirrored task contract/u },
    { name: "contract corrupt JSON", body: "{", message: /readable mirrored task contract/u },
    {
      name: "contract empty documents",
      body: JSON.stringify({ documents: [] }),
      message: /scaffold is not resolvable/u,
    },
    {
      name: "contract missing readiness descriptor",
      body: JSON.stringify({ documents: [{ slot: "task.plan", path: "task_plan.md" }] }),
      message: /scaffold is not resolvable/u,
    },
  ]) {
    assert.throws(
      () => mirroredPlanContract(probe.body, "task-fleet-fleet", createError),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "runtime_task_package_unavailable", probe.name);
        assert.match((error as Error).message, probe.message, probe.name);
        return true;
      },
    );
  }
});

test(
  "the center delivers the task's worktree binding and refuses a second node's dispatch while the lease is held",
  { timeout: causalContextTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const { repoId, taskId } = fixture.subject;
    const context = await fixture.host.read(repoId, "repo.tasks.runtimeContext.read", { taskId }, fixture.auth);
    assert.deepEqual(
      {
        schema: context.schema,
        taskId: context.taskId,
        riskTier: context.riskTier,
        riskTierFlowVersion: context.riskTierFlowVersion,
        worktree: context.worktree,
        continuationContext: context.continuationContext,
      },
      {
        schema: "task-runtime-context-read/v3",
        taskId,
        riskTier: "medium",
        riskTierFlowVersion: 1,
        worktree: { branch: taskId, path: `.worktrees/${taskId}` },
        continuationContext: null,
      },
    );
    assert.match(context.reviewerNote, /closeout-reviewer/u);
    await assert.rejects(
      fixture.host.read(repoId, "repo.tasks.causalContext.read" as never, { taskId }, fixture.auth),
      "the superseded read name is gone, not aliased",
    );
    const late = {
        ...fixture.subject,
        nodeId: "node-two",
        viewId: "node-two_task-fleet",
        executionId: "execution-late",
      },
      dispatchKey = "late-node-dispatch",
      hash = createHash("sha256").update(`${repoId}\0${dispatchKey}`).digest("hex"),
      dispatch = (assignment: typeof fixture.subject, role: string | null) =>
        fixture.host
          .runtimeIngress(
            repoId,
            {
              kind: "event",
              type: "runtime_dispatch_requested",
              opId: `runtime-spawn-${hash.slice(0, 32)}`,
              payload: {
                dispatchKey,
                dispatchId: `dispatch_${hash.slice(0, 24)}`,
                runtimeSessionId: `runtime_${hash.slice(24, 48)}`,
                role,
                taskId: assignment.taskId,
                executionId: assignment.executionId,
              },
              dispatchContext: { role, taskId: assignment.taskId, executionId: assignment.executionId },
            },
            fixture.owners.auth(assignment),
          )
          .then(
            (receipt) => String(receipt.code ?? receipt.outcome),
            (error: unknown) => String((error as { readonly code?: unknown }).code),
          );
    assert.equal(await dispatch(late, null), "runtime_task_lease_required");
    assert.notEqual(await dispatch(fixture.subject, null), "runtime_task_lease_required");
    assert.equal(await dispatch(late, "reviewer"), "task_not_submitted");
  },
);
