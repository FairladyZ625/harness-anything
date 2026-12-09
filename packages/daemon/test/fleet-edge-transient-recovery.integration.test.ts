// harness-test-tier: integration
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { pathToFileURL } from "node:url";
import { managedRbacSessionStore } from "@harness-anything/authorization/keycloak/managed-rbac-service";
import { makeTaskEventReader } from "@harness-anything/storage";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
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
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { fleetFixture, git, initRepo, localAuthFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { definition, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";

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
