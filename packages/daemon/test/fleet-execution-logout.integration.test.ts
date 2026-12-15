// harness-test-tier: integration
import {
  waitForArrival,
  waitForDurableValue,
  watchDirectoryArrival,
  watchFileArrival,
} from "../../../tools/fixtures/event-arrival.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { readRuntimeExecutionPrincipal } from "../src/daemon-host/runtime-execution-principal-store.ts";
import { authenticateRuntimeExecutionPrincipal } from "../src/daemon-host/runtime-execution-credential.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import {
  runFleetTaskCommandClient,
  runFleetRuntimeEventClient,
  runFleetWriteClient,
} from "../src/daemon-host/fleet/peer.ts";
import { identitySessionStore, signInAt } from "./keycloak.fixtures.ts";
import { createIdentitySession as IdentitySessionPort } from "../src/daemon-host/identity-session.ts";
import { fleetFixture, git, localAuthFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";
import { spawnCli } from "./fixtures/runtime-ingress.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { waitForLocalIdentityRetirement } from "./fixtures/fleet-settled-identity/local-identity.ts";

// Real provider process, child CLI, edge socket, Fleet TLS, center writer and isolated realm.
// The edge has neither a center admin config nor a center secret.
test("edge execution requires a device session after logout without center configuration", async (t) => {
  // Each phase drives real CLI processes. Bound a stalled phase independently of
  // the time already spent on earlier phases, retaining the same live dispatches.
  const scenario = exerciseLogout();
  for (const phase of ["worker submission", "superseded review", "identity retirement"] as const) {
    let completed = false;
    await t.test(phase, { timeout: process.platform === "win32" ? 240_000 : 120_000 }, async () => {
      const step = await scenario.next();
      assert.equal(step.value, phase);
      assert.equal(step.done, phase === "identity retirement");
      completed = true;
    });
    if (!completed) return;
  }

  async function* exerciseLogout() {
    let cleanup = async () => {};
    t.after(() => cleanup());
    const live = new Set<string>();
    const f = await fleetFixture(
      t,
      ["tasks/task-fleet-fleet"],
      [],
      "local",
      undefined,
      [{ instanceId: "edge-worker", enabled: true }],
      false,
    );
    const loginAuthorityUrl = "https://keycloak.fixture:443",
      loginIssuer = `${loginAuthorityUrl}/realms/harness`;
    const amendedSurfaces = await f.host.run(
      f.subject.repoId,
      {
        kind: "task-amend",
        taskId: f.subject.taskId,
        patches: [{ field: "surfaces", value: '["harness/skills/test-isolation/**"]' }],
      },
      localAuthFixture(),
    );
    assert.equal(amendedSurfaces.outcome, "applied", JSON.stringify(amendedSurfaces));
    await waitForFleetPublication(f.host, f.subject.repoId, amendedSurfaces.opId, localAuthFixture());
    const startedTask = await f.host.run(
      f.subject.repoId,
      { kind: "task-start", taskId: f.subject.taskId, executionId: f.subject.executionId },
      f.auth,
    );
    assert.equal(startedTask.outcome, "applied", JSON.stringify(startedTask));
    await waitForFleetPublication(f.host, f.subject.repoId, startedTask.opId, f.auth);
    const centerConfigPath = path.join(f.root, "user/rbac/config.json");
    writeFileSync(
      centerConfigPath,
      JSON.stringify({
        ...JSON.parse(readFileSync(centerConfigPath, "utf8")),
        listener: {
          address: "127.0.0.1",
          hostname: "keycloak.fixture",
          port: 443,
          certificateFile: f.certFile,
          certificateKeyFile: path.join(f.root, "tls.key"),
        },
      }),
    );
    for (const nodeId of ["node-one", "node-two", "node-slow"])
      f.owners.keycloak.interactiveSession("person-owner", nodeId, loginAuthorityUrl, `device-token-${nodeId}`);
    const networkFetch = globalThis.fetch;
    let offline = false;
    t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      if (offline && String(input).startsWith(f.owners.url)) throw new Error("Isolated Keycloak unavailable");
      return String(input).startsWith(loginAuthorityUrl)
        ? f.owners.keycloak.fetch(input, init)
        : networkFetch(input, init);
    });
    const center = await f.center(
        undefined,
        loginAuthorityUrl,
        (auth) => IdentitySessionPort(path.join(f.root, "user")).bind(auth),
        (credential) => authenticateRuntimeExecutionPrincipal(() => f.host.sessionCenter(), credential),
      ),
      repoId = f.subject.repoId,
      taskId = f.subject.taskId;
    const edgeRoot = path.join(f.root, "edge"),
      userRoot = path.join(f.root, "edge-user"),
      viewRoot = path.join(f.root, "view");
    mkdirSync(path.join(userRoot, "rbac"), { recursive: true });
    writeFileSync(
      path.join(userRoot, "rbac", "config.json"),
      JSON.stringify({ schema: "harness-managed-rbac/v1", mode: "external" }),
    );
    const remote = path.join(f.root, "delivery.git");
    // Preserve the pre-publication code cut without publishing a fixture branch.
    const codeBaseline = git(f.repo, "log", "--reverse", "--format=%H").split("\n")[1]!;
    git(f.root, "clone", "--bare", f.repo, remote);
    git(remote, "update-ref", "refs/heads/main", codeBaseline);
    git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
    git(f.repo, "remote", "add", "origin", remote);
    git(f.repo, "fetch", "-q", "origin");
    git(f.repo, "remote", "set-head", "origin", "main");
    git(f.root, "clone", "--branch", "main", remote, edgeRoot);
    git(edgeRoot, "config", "user.name", "Fleet Test");
    git(edgeRoot, "config", "user.email", "fleet@example.invalid");
    const config = {
      host: "127.0.0.1",
      port: center.port,
      caPath: f.certFile,
      servername: "localhost",
      nodeId: f.subject.nodeId,
      credential: "machine-secret",
      repoId,
      viewRoot,
      quotaBytes: 64 * 1024 * 1024,
      waitTimeoutMs: 5000,
    };
    let loginVersion = 0;
    const deviceAccessTokens = new Map([
      [config.nodeId, `device-token-${config.nodeId}`],
      ["node-slow", "device-token-node-slow"],
    ]);
    const centerAuth = () => ({
      ...f.auth,
      humanAccessToken: deviceAccessTokens.get(config.nodeId)!,
    });
    const approveDeviceAgain = (userRoot: string, nodeId: string, previous: string) => {
      const session = JSON.parse(previous);
      f.owners.keycloak.endInteractiveSession(session.accessToken);
      const accessToken = `approved-${nodeId}-${++loginVersion}`;
      f.owners.keycloak.interactiveSession(session.personId, nodeId, loginAuthorityUrl, accessToken);
      identitySessionStore(userRoot, loginIssuer).write(JSON.stringify({ ...session, accessToken }));
      deviceAccessTokens.set(nodeId, accessToken);
    };
    const peer = {
      ...config,
      ca: f.cert,
      hostname: config.host,
      readAccessToken: async () => deviceAccessTokens.get(config.nodeId),
    };
    writeFleetEdgeConfig(userRoot, repoId, config);
    await catchUpReplica({
      ...peer,
      diskQuotaBytes: config.quotaBytes,
    });
    applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull");
    registerBootstrappedDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId,
      mode: "remote-edge",
      userRoot,
      createConvenienceLinks: false,
    });
    const provider = writeProviderExecutable(
      path.join(f.root, "provider.mjs"),
      `
    import fs from "node:fs"; import path from "node:path";
    if (process.argv[2] === "login" && process.argv[3] === "status") process.exit(0);
    fs.readFileSync(0, "utf8");
    const id = process.env.HARNESS_ACTOR.split(":").at(-1), root = ${JSON.stringify(f.root)};
    const keys = ["HARNESS_EXECUTION_CREDENTIAL", "HARNESS_EXECUTION_EXPIRES_AT", "HARNESS_ACTOR", "HARNESS_DAEMON_USER_ROOT", "HARNESS_DAEMON_ID", "HARNESS_DAEMON_ENDPOINT", "HARNESS_DAEMON_REPO_ID", "HARNESS_CANONICAL_ROOT", "HARNESS_TASK_BOUND", "HARNESS_DAEMON_RELAY", "HARNESS_DAEMON_REMOTE_EDGE"];
    fs.writeFileSync(path.join(root, id + ".tmp"), JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k]]))), { mode: 0o600 });
    fs.renameSync(path.join(root, id + ".tmp"), path.join(root, id + ".json"));
    console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
    const finish = () => { if (!fs.existsSync(path.join(root, id + ".finish")) && !fs.existsSync(path.join(root, "all.finish"))) return;
      watcher.close(); console.log(JSON.stringify({ type: "item.completed", item: { id: "final", type: "agent_message", text: "Edge completed after logout." } }));
      console.log(JSON.stringify({ type: "turn.completed" })); };
    const watcher = fs.watch(root, finish); finish();
  `,
    );
    f.owners.keycloak.interactiveSession("person-owner", f.subject.nodeId, loginAuthorityUrl);
    identitySessionStore(userRoot, loginIssuer).write(
      JSON.stringify({
        schema: "harness-oidc-session/v3",
        issuer: loginIssuer,
        accessToken: "token-person-owner",
        subject: "person-owner",
        personId: "person-owner",
        expiresAt: Date.now() + 3_600_000,
        roles: [],
        loginTarget: edgeRoot,
      }),
    );
    await IdentitySessionPort(userRoot).status(edgeRoot);
    const daemonOptions = {
      userRoot,
      daemonId: "edge-execution",
      buildSupersessionEnabled: false,
      runtimeDiscover: () => [
        {
          installationId: "edge-install",
          kindId: "codex",
          executablePath: provider,
          version: "fixture",
          observedAt: new Date().toISOString(),
        },
      ],
    };
    let daemon = await startDaemon(daemonOptions);
    assert.ok("stop" in daemon);
    cleanup = async () => {
      writeFileSync(path.join(f.root, "all.finish"), "finish");
      for (const runtimeSessionId of live) {
        await requestDaemonJsonRpcAt(
          daemon.endpoint,
          "repo.agentRuntime.cancel",
          { repo: { repoId: repoId }, payload: { runtimeSessionId } },
          1000,
          30_000,
        );
      }
      await daemon.stop();
    };
    const rpc = (method: string, params: JsonObject) =>
      requestDaemonJsonRpcAt(daemon.endpoint, method, params, 1000, 30_000);
    await waitForDurableValue(async () => {
      const status = await rpc("daemon.status", {});
      assert.notEqual(status.ok, false, JSON.stringify(status));
      const row = (status.repos as JsonObject[])?.find((repo) => repo.repoId === repoId);
      assert.notEqual(row?.state, "unavailable", JSON.stringify(status));
      return row?.state === "attached" ? true : null;
    });
    const created = await rpc("daemon.runtimeInstance.create", {
      payload: {
        instanceId: "edge-worker",
        name: "Edge worker",
        kindId: "codex",
        installationId: "edge-install",
        providerId: "openai",
        models: ["fixture"],
        permissionMode: "workspace-write",
        isolationState: "enforced",
        authMode: "subscription",
      },
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const spawned = await rpc("repo.agentRuntime.spawn", {
      repo: { repoId: repoId },
      payload: {
        runtimeInstanceId: "edge-worker",
        taskId,
        prompt: "Verify edge credential",
        dispatchKey: "edge-credential",
      },
    });
    assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
    const runtimeId = String(spawned.runtimeSessionId);
    live.add(runtimeId);
    const env = await waitForArrival(
      async () =>
        existsSync(path.join(f.root, `${runtimeId}.json`))
          ? (JSON.parse(readFileSync(path.join(f.root, `${runtimeId}.json`), "utf8")) as NodeJS.ProcessEnv)
          : null,
      watchFileArrival(path.join(f.root, `${runtimeId}.json`)),
    );
    assert.ok(env.HARNESS_EXECUTION_CREDENTIAL);
    assert.equal(
      readRuntimeExecutionPrincipal(edgeRoot, env.HARNESS_EXECUTION_CREDENTIAL)?.personId,
      "person-owner",
      JSON.stringify(readDispatchStream(edgeRoot, String(spawned.dispatchId))?.records),
    );
    assert.deepEqual(readRuntimeExecutionPrincipal(edgeRoot, env.HARNESS_EXECUTION_CREDENTIAL)?.surfaces, [
      "harness/skills/test-isolation/**",
    ]);
    const submitSurface = (target: string) =>
      runFleetWriteClient({
        ...peer,
        channel: "collaborator",
        executionCredential: env.HARNESS_EXECUTION_CREDENTIAL,
        changes: [{ path: target, body: Buffer.from("# Worker surface\n"), baseBlobSha256: null }],
      });
    const writtenSurface = await submitSurface("skills/test-isolation/worker-surface.md");
    assert.equal(writtenSurface.center.outcome, "applied", JSON.stringify(writtenSurface.center));
    const ungrantedSurface = await submitSurface("skills/gui-e2e/ungranted.md");
    assert.equal(ungrantedSurface.center.outcome, "op_rejected", JSON.stringify(ungrantedSurface.center));
    assert.equal(ungrantedSurface.center.code, "execution_credential_rejected");
    const executionPrincipalRecord = readDispatchStream(edgeRoot, String(spawned.dispatchId))?.records.find(
      (record) => record.kind === "execution_principal",
    );
    assert.equal(typeof executionPrincipalRecord?.grantFingerprint, "string");
    assert.equal(JSON.stringify(executionPrincipalRecord).includes(env.HARNESS_EXECUTION_CREDENTIAL), false);
    assert.equal(
      readRuntimeExecutionPrincipal(edgeRoot, env.HARNESS_EXECUTION_CREDENTIAL, Number.MAX_SAFE_INTEGER),
      null,
    );
    const edgeProviderConfig = JSON.parse(readFileSync(path.join(userRoot, "rbac/config.json"), "utf8")) as {
      readonly mode: string;
      readonly url?: string;
    };
    assert.equal(edgeProviderConfig.mode, "external");
    assert.equal(edgeProviderConfig.url, undefined, "the edge needs a provider selector, not center configuration");
    assert.equal(existsSync(path.join(userRoot, "rbac/center-client-secret")), false);
    const worktree = path.join(edgeRoot, ".worktrees", taskId);
    const cli = async (args: string[]) => {
      const result = await spawnCli(["--root", worktree, "--json", ...args], { ...process.env, ...env });
      assert.ok(result.stdout.trim(), result.stderr);
      return JSON.parse(result.stdout) as JsonObject;
    };
    await catchUpReplica({
      ...peer,
      diskQuotaBytes: config.quotaBytes,
    });
    applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull");
    const initialLocalRead = await cli(["task", "show", taskId]);
    assert.equal(initialLocalRead.outcome, "applied", JSON.stringify(initialLocalRead));
    const initialDeviceSession = identitySessionStore(userRoot, loginIssuer).read()!;
    const edgeLogout = await rpc("daemon.rbac.manage", { operation: "logout", rootDir: edgeRoot });
    assert.equal(edgeLogout.ok, true, JSON.stringify(edgeLogout));
    const logout = await IdentitySessionPort(path.join(f.root, "user")).logout();
    assert.equal(logout.ok, true, JSON.stringify(logout));
    await daemon.stop();
    daemon = await startDaemon(daemonOptions);
    assert.ok("stop" in daemon);
    await waitForDurableValue(async () => {
      const status = await rpc("daemon.status", {});
      assert.notEqual(status.ok, false, JSON.stringify(status));
      const row = (status.repos as JsonObject[])?.find((repo) => repo.repoId === repoId);
      assert.notEqual(row?.state, "unavailable", JSON.stringify(status));
      return row?.state === "attached" ? true : null;
    });
    assert.equal((await cli(["task", "show", taskId])).code, "authentication_required");
    // dec_F01770FD0DCF72683B7C4C7A47: task credentials do not replace a signed-in device.
    approveDeviceAgain(userRoot, config.nodeId, initialDeviceSession);
    for (const args of [
      ["task", "show", taskId],
      ["task", "read-set", taskId],
      ["doc", "status", "--task", taskId],
    ]) {
      const result = await cli(args);
      assert.equal(result.outcome, "applied", JSON.stringify(result));
    }
    // Relayed fleet commands carry the dispatch credential the relay injects, so this negative probe
    // uses the direct daemon socket where the caller's own credential is the one under test.
    const unknownCredential = await spawnCli(["--root", worktree, "--json", "task", "show", taskId], {
      ...process.env,
      ...env,
      HARNESS_DAEMON_ENDPOINT: daemon.endpoint,
      HARNESS_DAEMON_RELAY: undefined,
      HARNESS_EXECUTION_CREDENTIAL: "unknown-execution-credential",
    });
    assert.match(unknownCredential.stdout, /authorization_denied/u);
    const progress = await cli(["task", "progress", "append", taskId, "--text", "Edge worker after logout."]);
    assert.equal(progress.outcome, "applied", JSON.stringify(progress));
    const fact = await cli([
      "fact",
      "record",
      "--task",
      taskId,
      "--statement",
      "Edge credential remained valid after logout.",
      "--source",
      "fixture",
      "--confidence",
      "high",
    ]);
    assert.equal(fact.outcome, "applied", JSON.stringify(fact));
    const artifactBytes = Buffer.from([0, 255, 1, 2]);
    writeFileSync(path.join(worktree, "incoming.bin"), artifactBytes);
    const artifact = await cli([
      "task",
      "artifact",
      "add",
      taskId,
      "--source",
      "incoming.bin",
      "--destination",
      "artifacts/evidence.bin",
    ]);
    assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
    await waitForFleetPublication(f.host, repoId, String(artifact.opId), f.auth);
    assert.deepEqual(
      readFileSync(path.join(f.repo, "harness/tasks/task-fleet-fleet/artifacts/evidence.bin")),
      artifactBytes,
    );
    const secret = env.HARNESS_EXECUTION_CREDENTIAL!;
    await assert.rejects(
      runFleetRuntimeEventClient({
        ...peer,
        nodeId: "node-slow",
        readAccessToken: async () => deviceAccessTokens.get("node-slow"),
        executionCredential: secret,
        opId: "wrong-node",
        eventType: "runtime_session_exited",
        payload: { runtimeSessionId: runtimeId, exitedAt: new Date().toISOString(), exitCode: 0 },
      }),
      { code: "execution_credential_rejected" },
    );
    // Edge reads answer from the local read model; a revocation lands at the next sync attempt.
    const resync = async () => {
      const { schema: _schema, waitTimeoutMs, ...connection } = config;
      return rpc("daemon.fleet.edge.sync", {
        payload: { ...connection, timeoutMs: waitTimeoutMs, workspaceRoot: edgeRoot },
      });
    };
    f.owners.keycloak.revoke("person-owner", repoId, ["repository-read"]);
    const revoked = await resync();
    assert.equal(revoked.code, "authorization_denied", JSON.stringify(revoked));
    assert.equal((await cli(["task", "show", taskId])).code, "authorization_denied");
    f.owners.keycloak.permit("person-owner", repoId, ["repository-read"]);
    const permitted = await resync();
    assert.equal(permitted.ok, true, JSON.stringify(permitted));
    assert.notEqual(readReplicaGeneration(path.join(viewRoot, "repos", repoId, "views", config.nodeId)), null);
    assert.equal((await cli(["task", "show", taskId])).outcome, "applied");
    // Local Ed25519 capability tokens never create a Keycloak OAuth2 client per dispatch.
    assert.equal(f.owners.keycloak.nodeClients.get(secret.split(":")[0]!), undefined);
    const tamperedSecret = secret.slice(0, -1) + (secret.endsWith("A") ? "B" : "A");
    await assert.rejects(
      runFleetTaskCommandClient({
        ...peer,
        executionCredential: tamperedSecret,
        opId: "tampered-worker-progress",
        taskId,
        action: { kind: "task-progress-append", taskId, text: "Tampered worker must not write." },
        waitMs: 0,
      }),
      { code: "execution_credential_rejected" },
    );
    const expiredAuthority = await IdentitySessionPort(path.join(f.root, "user")).center();
    const expiredSecret = await expiredAuthority.provider.issueExecutionCredential(expiredAuthority.accessToken, {
      personId: "person-owner",
      repoId,
      runtimeSessionId: runtimeId,
      dispatchId: String(spawned.dispatchId),
      taskId,
      executionId: f.subject.executionId,
      role: "implementation",
      source: { kind: "node", nodeId: config.nodeId },
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    // Worker business writes retain the TTL; runtime observation frames use the node's identity.
    await assert.rejects(
      runFleetTaskCommandClient({
        ...peer,
        executionCredential: expiredSecret,
        opId: "expired-worker-progress",
        taskId,
        action: { kind: "task-progress-append", taskId, text: "Expired worker must not write." },
        waitMs: 0,
      }),
      { code: "execution_credential_rejected", message: /expired at/u },
    );
    // Reassigning the node voids the execution's authority at the center; reads stay local.
    f.setOwner("person-other");
    // dec_F01770FD0DCF72683B7C4C7A47: the previous owner's session ends at transfer.
    f.owners.keycloak.endInteractiveSession(
      JSON.parse(identitySessionStore(userRoot, loginIssuer).read()!).accessToken,
    );
    const reassigned = await cli(["task", "progress", "append", taskId, "--text", "Owner was reassigned."]);
    assert.equal(reassigned.outcome, "op_rejected", JSON.stringify(reassigned));
    f.setOwner("person-owner");
    const restoredSession = JSON.parse(initialDeviceSession);
    const restoredAccessToken = `approved-after-owner-return-${config.nodeId}`;
    deviceAccessTokens.set(config.nodeId, restoredAccessToken);
    f.owners.keycloak.interactiveSession("person-owner", config.nodeId, loginAuthorityUrl, restoredAccessToken);
    identitySessionStore(userRoot, loginIssuer).write(
      JSON.stringify({ ...restoredSession, accessToken: restoredAccessToken }),
    );
    f.owners.keycloak.interactiveSession("person-owner", config.nodeId, loginAuthorityUrl, restoredAccessToken);
    offline = true;
    const offlineShow = await cli(["task", "show", taskId]);
    assert.equal(offlineShow.outcome, "applied", JSON.stringify(offlineShow));
    assert.ok(offlineShow.freshness, JSON.stringify(offlineShow));
    offline = false;
    await catchUpReplica({
      ...peer,
      diskQuotaBytes: config.quotaBytes,
    });
    applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull");
    writeFileSync(
      path.join(edgeRoot, "harness/tasks/task-fleet-fleet/closeout.md"),
      "## Summary\nEdge implementation evidence.\n## Verification\nReal CLI after logout passed.\n## Residual Risk\nFixture only.\n## Same Mechanism Elsewhere\nFleet scopes bind the canonical dispatch.\n",
    );
    const frozenEvidencePath = "tasks/task-fleet-fleet/artifacts/full-evidence.txt",
      frozenEvidence = `FROZEN-HEAD\n${"accepted evidence line🛰\n".repeat(9000)}FROZEN-TAIL\n`;
    writeFileSync(path.join(edgeRoot, "harness", frozenEvidencePath), frozenEvidence);
    const doc = await cli(["doc", "sync", "--submit", "--task", taskId]);
    assert.equal(doc.outcome, "applied", JSON.stringify(doc));
    const unchanged = await cli(["doc", "sync", "--submit", "--task", taskId]);
    assert.equal(unchanged.outcome, "no_changes", JSON.stringify(unchanged));
    const submitted = await cli(["task", "submit", taskId]);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    yield "worker submission";
    signInAt(path.join(f.root, "user"), "person-owner");
    await catchUpReplica({
      ...peer,
      diskQuotaBytes: config.quotaBytes,
    });
    applyFleetMirrorCut(viewRoot, repoId, edgeRoot, "pull");
    const reviewRoot = path.join(f.root, "review-edge"),
      reviewUser = path.join(f.root, "review-user"),
      reviewView = path.join(f.root, "review-view");
    mkdirSync(path.join(reviewUser, "rbac"), { recursive: true });
    writeFileSync(
      path.join(reviewUser, "rbac", "config.json"),
      JSON.stringify({ schema: "harness-managed-rbac/v1", mode: "external" }),
    );
    git(f.root, "clone", remote, reviewRoot);
    const reviewConfig = { ...config, nodeId: "node-slow", viewRoot: reviewView };
    const { schema: _schema, ...reviewRoute } = reviewConfig;
    writeFleetEdgeConfig(reviewUser, repoId, reviewConfig);
    await catchUpReplica({
      ...peer,
      nodeId: "node-slow",
      readAccessToken: async () => deviceAccessTokens.get("node-slow"),
      viewRoot: reviewView,
      diskQuotaBytes: config.quotaBytes,
    });
    applyFleetMirrorCut(reviewView, repoId, reviewRoot, "pull");
    registerBootstrappedDaemonRepo({
      canonicalRoot: reviewRoot,
      repoId,
      mode: "remote-edge",
      userRoot: reviewUser,
      createConvenienceLinks: false,
    });
    f.owners.keycloak.interactiveSession("person-owner", "node-slow", loginAuthorityUrl);
    identitySessionStore(reviewUser, loginIssuer).write(
      JSON.stringify({
        schema: "harness-oidc-session/v3",
        issuer: loginIssuer,
        accessToken: "token-person-owner",
        subject: "person-owner",
        personId: "person-owner",
        expiresAt: Date.now() + 3_600_000,
        roles: [],
        loginTarget: reviewRoot,
      }),
    );
    const reviewDaemon = await startDaemon({
      userRoot: reviewUser,
      daemonId: "review-execution",
      buildSupersessionEnabled: false,
      runtimeDiscover: () => [
        {
          installationId: "edge-install",
          kindId: "codex",
          executablePath: provider,
          version: "fixture",
          observedAt: new Date().toISOString(),
        },
      ],
    });
    assert.ok("stop" in reviewDaemon);
    const reviewRpc = (method: string, params: JsonObject) =>
      requestDaemonJsonRpcAt(reviewDaemon.endpoint, method, params, 1000, 30_000);
    const reviewLive = new Set<string>(),
      firstCleanup = cleanup;
    cleanup = async () => {
      writeFileSync(path.join(f.root, "all.finish"), "finish");
      for (const runtimeSessionId of reviewLive)
        await reviewRpc("repo.agentRuntime.cancel", {
          repo: { repoId: reviewRoute.repoId },
          payload: { runtimeSessionId },
        });
      await reviewDaemon.stop();
      await firstCleanup();
    };
    await waitForDurableValue(async () => {
      const status = await reviewRpc("daemon.status", {});
      return (status.repos as JsonObject[])?.some((row) => row.state === "attached") ? true : null;
    });
    assert.equal(
      (
        await reviewRpc("daemon.runtimeInstance.create", {
          payload: {
            instanceId: "edge-worker",
            name: "Edge reviewer",
            kindId: "codex",
            installationId: "edge-install",
            providerId: "openai",
            models: ["fixture"],
            permissionMode: "workspace-write",
            isolationState: "enforced",
            authMode: "subscription",
          },
        })
      ).ok,
      true,
    );
    const spawnReviewer = (dispatchKey: string) =>
      reviewRpc("repo.agentRuntime.spawn", {
        repo: { repoId: reviewRoute.repoId },
        payload: {
          runtimeInstanceId: "edge-worker",
          taskId,
          role: "reviewer",
          cwd: { scope: "repo-root" },
          prompt: "Review the submitted cut.",
          dispatchKey,
        },
      });
    const cancelSpawn = await spawnReviewer("edge-review-s1-cancel");
    assert.equal(cancelSpawn.outcome, "applied", JSON.stringify(cancelSpawn));
    const cancelRuntime = String(cancelSpawn.runtimeSessionId),
      cancelDispatch = String(cancelSpawn.dispatchId);
    reviewLive.add(cancelRuntime);
    const reviewSpawn = await spawnReviewer("edge-review-s1");
    assert.equal(reviewSpawn.outcome, "applied", JSON.stringify(reviewSpawn));
    let reviewRuntime = String(reviewSpawn.runtimeSessionId),
      reviewDispatch = String(reviewSpawn.dispatchId);
    reviewLive.add(reviewRuntime);
    let reviewEnv = await waitForArrival(
      async () =>
        existsSync(path.join(f.root, `${reviewRuntime}.json`))
          ? (JSON.parse(readFileSync(path.join(f.root, `${reviewRuntime}.json`), "utf8")) as NodeJS.ProcessEnv)
          : null,
      watchFileArrival(path.join(f.root, `${reviewRuntime}.json`)),
    );
    assert.ok(reviewEnv.HARNESS_EXECUTION_CREDENTIAL);
    assert.notEqual(reviewEnv.HARNESS_EXECUTION_CREDENTIAL, secret);
    const reviewProviderConfig = JSON.parse(readFileSync(path.join(reviewUser, "rbac/config.json"), "utf8")) as {
      readonly mode: string;
      readonly url?: string;
    };
    assert.equal(reviewProviderConfig.mode, "external");
    assert.equal(reviewProviderConfig.url, undefined, "the edge needs a provider selector, not center configuration");
    const savedReviewSession = identitySessionStore(reviewUser, loginIssuer).read()!;
    assert.equal((await reviewRpc("daemon.rbac.manage", { operation: "logout", rootDir: reviewRoot })).ok, true);
    await IdentitySessionPort(path.join(f.root, "user")).logout();
    const reviewCli = async (args: string[]) => {
      const result = await spawnCli(["--root", reviewRoot, "--json", ...args], { ...process.env, ...reviewEnv });
      assert.ok(result.stdout.trim(), result.stderr);
      return JSON.parse(result.stdout) as JsonObject;
    };
    const loggedOutReview = await reviewCli(["task", "show", taskId]);
    assert.equal(loggedOutReview.code, "authentication_required", JSON.stringify(loggedOutReview));
    approveDeviceAgain(reviewUser, "node-slow", savedReviewSession);
    const reviewedTask = await reviewCli(["task", "show", taskId]);
    assert.equal(reviewedTask.outcome, "applied", JSON.stringify(reviewedTask));
    // Frozen evidence is served by the center, even when the edge's workspace content differs.
    writeFileSync(path.join(reviewRoot, "harness", frozenEvidencePath), "Changed local evidence.\n");
    const fullEvidence = await reviewCli(["doc", "show", "--path", `harness/${frozenEvidencePath}`]);
    assert.equal(fullEvidence.outcome, "applied", JSON.stringify(fullEvidence));
    assert.equal(fullEvidence.evidenceContentEncoding, "utf8");
    assert.equal(typeof fullEvidence.evidenceFile, "string");
    assert.equal(readFileSync(String(fullEvidence.evidenceFile), "utf8"), frozenEvidence);
    t.diagnostic(`Frozen evidence read ${Buffer.byteLength(frozenEvidence)} bytes through center chunk frames.`);
    const rawEvidence = await spawnCli(
      ["--root", reviewRoot, "doc", "show", "--path", `harness/${frozenEvidencePath}`, "--raw"],
      {
        ...process.env,
        ...reviewEnv,
      },
    );
    assert.equal(rawEvidence.stdout, frozenEvidence);
    const binaryEvidence = await reviewCli([
      "doc",
      "show",
      "--path",
      "harness/tasks/task-fleet-fleet/artifacts/evidence.bin",
    ]);
    assert.equal(binaryEvidence.evidenceContentEncoding, "base64");
    assert.equal(typeof binaryEvidence.evidenceFile, "string");
    assert.deepEqual(readFileSync(String(binaryEvidence.evidenceFile)), artifactBytes);
    // dec_CF96A3C910B31D2D7498F32DDD/CH2: unfrozen reads use the shared live document view.
    for (const readablePath of [
      "harness/tasks/task-other/artifacts/full-evidence.txt",
      "harness/tasks/task-fleet-fleet/artifacts/unregistered.txt",
      "harness/tasks/task-fleet-fleet/task_plan.md",
    ])
      assert.notEqual((await reviewCli(["doc", "show", "--path", readablePath])).code, "execution_credential_rejected");
    assert.equal((await reviewCli(["doc", "show", "--path", "../task_plan.md"])).outcome, "op_rejected");
    for (const [nodeId, executionCredential] of [
      ["node-slow", secret],
      [config.nodeId, reviewEnv.HARNESS_EXECUTION_CREDENTIAL!],
    ]) {
      const crossed = await runFleetTaskCommandClient({
        ...peer,
        nodeId,
        readAccessToken: async () => deviceAccessTokens.get(nodeId),
        executionCredential,
        opId: `crossed-${nodeId}`,
        taskId,
        action: { kind: "task-progress-append", taskId, text: "crossed credential probe" },
        waitMs: 0,
      });
      assert.equal(crossed.code, "execution_credential_rejected");
    }
    assert.equal(
      (await reviewCli(["task", "progress", "append", taskId, "--text", "Not a reviewer action."])).code,
      "execution_credential_rejected",
    );
    const reportDir = path.join(reviewRoot, "harness/tasks/task-fleet-fleet/artifacts/reports");
    mkdirSync(reportDir, { recursive: true });
    let packet = `harness/tasks/task-fleet-fleet/artifacts/reports/${reviewDispatch}.json`;
    writeFileSync(
      path.join(reviewRoot, packet),
      JSON.stringify({
        verdict: "approved",
        reason: "Verified edge execution.",
        evidenceChecked: ["CLI receipts"],
        findings: [],
        resolutions: [],
      }),
    );
    writeFileSync(
      path.join(reportDir, `${reviewDispatch}.md`),
      "# Review\n\nVerified edge execution and its bounded CLI receipts.\n",
    );
    const wrongReport = await reviewCli([
      "task",
      "review-execution",
      taskId,
      "--execution-id",
      f.subject.executionId,
      "--review-id",
      "review-other",
      "--from-file",
      packet,
    ]);
    assert.equal(wrongReport.code, "execution_credential_rejected", JSON.stringify(wrongReport));
    // Amend through the supported owner CLI path while the S1 reviewer remains live.
    // Only the edge document is edited; Fleet publishes it through the center writer.
    const show = async () => {
      const result = await f.host.run(repoId, { kind: "task-show", taskId }, localAuthFixture());
      assert.equal(result.outcome, "applied", JSON.stringify(result));
      return JSON.parse(String(result.evidence)) as {
        task: { status: string };
        executions: Array<{ executionId: string; submission: unknown }>;
        reviews: Array<{ reviewId: string }>;
      };
    };
    signInAt(path.join(f.root, "user"), "person-owner");
    const s1 = await show();
    assert.ok(Array.isArray(s1.reviews));
    const ownerSession = {
      schema: "harness-oidc-session/v3",
      issuer: loginIssuer,
      accessToken: "owner-return-node-one",
      subject: "person-owner",
      personId: "person-owner",
      expiresAt: Date.now() + 3_600_000,
      roles: [],
      loginTarget: edgeRoot,
    };
    f.owners.keycloak.interactiveSession("person-owner", f.subject.nodeId, loginAuthorityUrl, ownerSession.accessToken);
    identitySessionStore(userRoot, loginIssuer).write(JSON.stringify(ownerSession));
    const closeout = path.join(edgeRoot, "harness/tasks/task-fleet-fleet/closeout.md");
    writeFileSync(
      closeout,
      readFileSync(closeout, "utf8").replace(
        "Edge implementation evidence.",
        "Amended edge implementation evidence for S2.",
      ),
    );
    const amendedCli = await spawnCli(
      [
        "--root",
        worktree,
        "--json",
        "task",
        "submit",
        taskId,
        "--execution-id",
        f.subject.executionId,
        "--amend",
        "--as-owner",
      ],
      {
        ...process.env,
        ...env,
        HARNESS_EXECUTION_CREDENTIAL: undefined,
        HARNESS_ACTOR: undefined,
        HARNESS_TASK_BOUND: undefined,
      },
    );
    const amended = JSON.parse(amendedCli.stdout) as JsonObject;
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));
    const s2 = await show();
    assert.notDeepEqual(
      s2.executions.find((execution) => execution.executionId === f.subject.executionId)?.submission,
      s1.executions.find((execution) => execution.executionId === f.subject.executionId)?.submission,
      "the supported amendment must change the submitted cut",
    );
    t.diagnostic("Owner CLI/Fleet TLS amended S1 to a distinct S2 submission.");
    // The stale credential still reads the local replica; the center refuses only its writes below.
    const staleRead = await reviewCli(["task", "show", taskId]);
    assert.equal(staleRead.outcome, "applied", JSON.stringify(staleRead));
    // CH2 preserves repository reads after amendment; only the stale receipt and success settlement are fenced.
    const supersededEvidence = await reviewCli(["doc", "show", "--path", `harness/${frozenEvidencePath}`]);
    assert.equal(supersededEvidence.outcome, "applied", JSON.stringify(supersededEvidence));
    assert.equal(supersededEvidence.evidenceContentEncoding, "utf8");
    assert.equal(typeof supersededEvidence.evidenceFile, "string");
    assert.equal(readFileSync(String(supersededEvidence.evidenceFile), "utf8"), frozenEvidence);
    const staleReceipt = await reviewCli([
      "task",
      "review-execution",
      taskId,
      "--execution-id",
      f.subject.executionId,
      "--review-id",
      `review-${reviewDispatch}`,
      "--from-file",
      packet,
    ]);
    assert.equal(staleReceipt.code, "execution_credential_rejected", JSON.stringify(staleReceipt));
    assert.deepEqual((await show()).reviews, s1.reviews, "rejected S1 receipt must not create a review");
    assert.equal(
      existsSync(path.join(f.repo, `harness/tasks/task-fleet-fleet/artifacts/reports/${reviewDispatch}.md`)),
      false,
    );
    await assert.rejects(
      runFleetRuntimeEventClient({
        ...peer,
        nodeId: "node-slow",
        readAccessToken: async () => deviceAccessTokens.get("node-slow"),
        opId: "stale-success-terminal",
        eventType: "runtime_session_outcome_observed",
        payload: {
          runtimeSessionId: reviewRuntime,
          outcome: "succeeded",
          exitCode: 0,
          result: null,
          resultRef: "artifact:stale-success",
        },
      }),
      { code: "execution_credential_rejected" },
    );
    await assert.rejects(
      runFleetRuntimeEventClient({
        ...peer,
        opId: "foreign-stale-exit",
        eventType: "runtime_session_exited",
        payload: { runtimeSessionId: reviewRuntime },
      }),
      { code: "execution_credential_rejected" },
    );
    const beforeStaleExit = await f.host.read(
      repoId,
      "repo.agentRuntime.sessions.read",
      { runtimeSessionId: reviewRuntime },
      centerAuth(),
    );
    assert.notEqual(beforeStaleExit.session.liveness, "exited");
    assert.equal(beforeStaleExit.session.activity.outcome, null);
    t.diagnostic("S1 reviewer read and fixed receipt rejected; canonical reviews unchanged and report absent.");
    assert.equal(s2.task.status, "in_review", "amend preserves the already forwarded review stage");
    deviceAccessTokens.set("node-slow", "owner-return-node-slow");
    f.owners.keycloak.interactiveSession("person-owner", "node-slow", loginAuthorityUrl, "owner-return-node-slow");
    identitySessionStore(reviewUser, loginIssuer).write(
      JSON.stringify({ ...ownerSession, accessToken: "owner-return-node-slow", loginTarget: reviewRoot }),
    );
    writeFileSync(path.join(f.root, `${reviewRuntime}.finish`), "finish");
    const waitForSettlement = async (runtimeSessionId: string) => {
      await f.host.awaitRuntimeSessions(
        repoId,
        { runtimeSessionIds: [runtimeSessionId] },
        { ...centerAuth(), connectionSignal: t.signal },
      );
      const result = await f.host.read(repoId, "repo.agentRuntime.sessions.read", { runtimeSessionId }, centerAuth());
      return result.session;
    };
    const waitForTerminalStream = (dispatchId: string) =>
      waitForArrival(
        () => {
          const stream = readDispatchStream(reviewRoot, dispatchId);
          return stream?.terminalOutcome ? stream : null;
        },
        watchDirectoryArrival(path.join(reviewRoot, ".harness/runtime")),
      );
    const staleSettled = await waitForSettlement(reviewRuntime);
    assert.equal(staleSettled.activity.outcome, "failed", JSON.stringify(f.runtimeArchiveReceipts));
    assert.equal(staleSettled.liveness, "exited");
    const staleStream = await waitForTerminalStream(reviewDispatch);
    assert.equal(staleStream?.terminalOutcome?.payload.reasonCode, "runtime_archive_failed");
    assert.match(staleStream?.terminalOutcome?.body ?? "", /execution_credential_rejected/u);
    reviewLive.delete(reviewRuntime);
    const cancelled = await reviewRpc("repo.agentRuntime.cancel", {
      repo: { repoId: reviewRoute.repoId },
      payload: { runtimeSessionId: cancelRuntime },
    });
    assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));
    // Cancellation acknowledgement can race the provider exit callback. Observe the
    // canonical exit as well as cancellation before inspecting completed settlement.
    const cancelSettled = await waitForSettlement(cancelRuntime);
    assert.ok(cancelSettled.activity.resultRef);
    assert.equal(cancelSettled.liveness, "exited");
    assert.equal(cancelSettled.activity.outcome, "cancelled");
    const cancelledStream = await waitForTerminalStream(cancelDispatch);
    assert.equal(cancelledStream.terminalOutcome?.payload.outcome, "cancelled", JSON.stringify(cancelledStream));
    reviewLive.delete(cancelRuntime);
    assert.deepEqual((await show()).reviews, s1.reviews, "neither stale settlement may register a review");
    for (const dispatchId of [reviewDispatch, cancelDispatch])
      assert.equal(
        existsSync(path.join(f.repo, `harness/tasks/task-fleet-fleet/artifacts/reports/${dispatchId}.md`)),
        false,
      );
    t.diagnostic(
      "Stale S1 natural exit and owner cancel reached canonical failed/cancelled terminals without reviews.",
    );
    yield "superseded review";
    await catchUpReplica({
      ...peer,
      nodeId: "node-slow",
      readAccessToken: async () => deviceAccessTokens.get("node-slow"),
      viewRoot: reviewView,
      diskQuotaBytes: config.quotaBytes,
    });
    applyFleetMirrorCut(reviewView, repoId, reviewRoot, "pull");
    const fresh = await spawnReviewer("edge-review-s2");
    assert.equal(fresh.outcome, "applied", JSON.stringify(fresh));
    reviewRuntime = String(fresh.runtimeSessionId);
    reviewDispatch = String(fresh.dispatchId);
    reviewLive.add(reviewRuntime);
    const oldSecret = reviewEnv.HARNESS_EXECUTION_CREDENTIAL;
    reviewEnv = await waitForArrival(
      async () =>
        existsSync(path.join(f.root, `${reviewRuntime}.json`))
          ? (JSON.parse(readFileSync(path.join(f.root, `${reviewRuntime}.json`), "utf8")) as NodeJS.ProcessEnv)
          : null,
      watchFileArrival(path.join(f.root, `${reviewRuntime}.json`)),
    );
    assert.ok(reviewEnv.HARNESS_EXECUTION_CREDENTIAL);
    assert.notEqual(reviewEnv.HARNESS_EXECUTION_CREDENTIAL, oldSecret);
    const s2DeviceSession = identitySessionStore(reviewUser, loginIssuer).read()!;
    assert.equal((await reviewRpc("daemon.rbac.manage", { operation: "logout", rootDir: reviewRoot })).ok, true);
    await IdentitySessionPort(path.join(f.root, "user")).logout();
    assert.equal((await reviewCli(["task", "show", taskId])).code, "authentication_required");
    approveDeviceAgain(reviewUser, "node-slow", s2DeviceSession);
    assert.equal((await reviewCli(["task", "show", taskId])).outcome, "applied");
    packet = `harness/tasks/task-fleet-fleet/artifacts/reports/${reviewDispatch}.json`;
    writeFileSync(
      path.join(reviewRoot, packet),
      JSON.stringify({
        verdict: "approved",
        reason: "Verified amended S2 cut.",
        evidenceChecked: ["S2 CLI receipts"],
        findings: [],
        resolutions: [],
      }),
    );
    writeFileSync(path.join(reportDir, `${reviewDispatch}.md`), "# Review\n\nVerified amended S2 cut.\n");
    const reviewed = await reviewCli([
      "task",
      "review-execution",
      taskId,
      "--execution-id",
      f.subject.executionId,
      "--review-id",
      `review-${reviewDispatch}`,
      "--from-file",
      packet,
    ]);
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    const consent = await reviewCli(["task", "complete", taskId, "--consent"]);
    assert.equal(consent.code, "execution_credential_rejected", JSON.stringify(consent));
    writeFileSync(path.join(f.root, `${reviewRuntime}.finish`), "finish");
    const reviewSettled = await waitForSettlement(reviewRuntime);
    // The edge settles without a local projection, so its reviewer settlement cannot witness the
    // registered review; the receipt stays honestly stopped instead of restating success from the
    // exit/result pair. The registered review itself is asserted through `show()` below.
    assert.equal(reviewSettled.activity.outcome, "stopped", JSON.stringify(f.runtimeArchiveReceipts));
    reviewLive.delete(reviewRuntime);
    writeFileSync(path.join(f.root, `${runtimeId}.finish`), "finish");
    const settled = await waitForSettlement(runtimeId);
    assert.equal(settled.liveness, "exited");
    // Same edge honesty: no local delivery witness, so the session reports its settled stopped.
    assert.equal(settled.activity.outcome, "stopped", JSON.stringify(f.runtimeArchiveReceipts));
    live.delete(runtimeId);
    signInAt(path.join(f.root, "user"), "person-owner");
    assert.ok((await show()).reviews.some((review) => review.reviewId === `review-${reviewDispatch}`));
    t.diagnostic("Fresh S2 reviewer read, fixed receipt and honest stopped settlement passed after logout.");
    // Canonical terminal visibility precedes local identity retirement. Pending evidence remains
    // observable until the real archive completes; credential expiry cannot satisfy this premise.
    t.diagnostic(`Settlement archive receipts: ${JSON.stringify(f.runtimeArchiveReceipts)}`);
    const retired = await waitForLocalIdentityRetirement(
      {
        rootDir: edgeRoot,
        dispatchId: String(spawned.dispatchId),
        credential: secret,
        expiresAt: env.HARNESS_EXECUTION_EXPIRES_AT!,
      },
      (state) => t.diagnostic(`Logout identity retirement: ${JSON.stringify(state)}`),
    );
    assert.equal(retired.evidenceSidecar, "stored");
    assert.equal(retired.evidenceSummary, "stored");
    // A relayed command whose worker host is gone reports the transport failure of its fixed relay:
    // it neither starts a daemon nor falls back to the edge user socket. (Callback relay uses POSIX Unix sockets.)
    if (env.HARNESS_DAEMON_RELAY === "1") {
      if (env.HARNESS_DAEMON_ENDPOINT) {
        const relayEndpoint = env.HARNESS_DAEMON_ENDPOINT;
        await waitForArrival(() => (existsSync(relayEndpoint) ? null : true), watchFileArrival(relayEndpoint));
      }
      const relayedAfter = await cli(["task", "progress", "append", taskId, "--text", "After settlement."]);
      assert.equal(relayedAfter.code, "daemon_unavailable", JSON.stringify(relayedAfter));
      assert.match(JSON.stringify(relayedAfter), /connect ENOENT \/tmp\/harness-anything-\d+\/r-[a-f0-9]{24}\.sock/u);
    }
    // The unexpired credential is absent from the edge's live identity carrier.
    const directAfter = await spawnCli(
      ["--root", worktree, "--json", "task", "progress", "append", taskId, "--text", "After settlement."],
      {
        ...process.env,
        ...env,
        HARNESS_DAEMON_ENDPOINT: daemon.endpoint,
        HARNESS_DAEMON_RELAY: undefined,
      },
    );
    const directReceipt = JSON.parse(directAfter.stdout) as JsonObject;
    assert.equal(directReceipt.code, "authorization_denied", JSON.stringify(directReceipt));
    return "identity retirement";
  }
});
