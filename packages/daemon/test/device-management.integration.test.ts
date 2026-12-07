// harness-test-tier: integration
// dec_F01770FD0DCF72683B7C4C7A47/CH5–CH7: one person's independently revocable devices.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { serveKeycloak } from "./keycloak.fixtures.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { AccessAdminService, type AccessAdminRequest } from "../src/daemon-host/access-admin-service.ts";
import { keycloakNodeRegistry } from "../src/daemon-host/fleet-center-admission.ts";
import { KeycloakPolicyAdapter, type KeycloakNode } from "@harness-anything/authorization/keycloak";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { fakeKeycloak, keycloakUserRoot, keycloakUrl, keycloakRealm } from "./keycloak.fixtures.ts";

test("owners rename, transfer, pause, reapprove, remove and globally revoke versioned devices", async (t) => {
  const user = keycloakUserRoot(),
    keycloak = fakeKeycloak();
  t.after(user.cleanup);
  keycloak.accessAdmin();
  keycloak.account("alice");
  keycloak.account("bob");
  const oidc = createIdentitySession(user.root, { fetch: keycloak.fetch }),
    admin = new AccessAdminService(oidc, user.root, { fetch: keycloak.fetch }),
    run = (request: AccessAdminRequest) => admin.run({ operationId: randomUUID(), ...request }),
    adapter = new KeycloakPolicyAdapter(
      { url: keycloakUrl, realm: keycloakRealm, resourceServerClientId: "harness-center" },
      keycloak.fetch,
    ),
    registry = keycloakNodeRegistry(async () => ({
      url: keycloakUrl,
      realm: keycloakRealm,
      clientId: "harness-center",
      accessToken: "center-token",
      provider: adapter,
    })),
    read = async (id: string) => (await adapter.readNode("center-token", id))!,
    devices = async () => (await run({ operation: "device-list" })).nodes as KeycloakNode[];
  for (const [nodeId, personId] of [
    ["A", "alice"],
    ["B", "alice"],
    ["C", "bob"],
  ]) {
    const reply = await run({
      operation: "node-register",
      nodeId,
      personId,
      systemName: `${nodeId}-system`,
      platform: "linux",
      displayName: `${nodeId}-display`,
      credentialFile: path.join(user.root, `${nodeId}.credential`),
    });
    assert.equal(reply.ok, true);
    keycloak.interactiveSession(personId!, nodeId!, keycloakUrl, `device-${nodeId}`);
  }
  user.signIn("alice", []);
  assert.deepEqual(
    (await devices()).map((node) => node.nodeId),
    ["A", "B"],
  );
  await assert.rejects(run({ operation: "device-pause", nodeId: "C", expectedVersion: "1" }), {
    code: "authorization_denied",
  });
  const original = await read("A"),
    competing = await Promise.all([
      run({ operation: "device-rename", nodeId: "A", displayName: "工作机 A", expectedVersion: "1" }),
      run({ operation: "device-rename", nodeId: "A", displayName: "stale", expectedVersion: "1" }),
    ]);
  assert.deepEqual(
    competing.map((reply) => reply.outcome),
    ["applied", "version_conflict"],
  );
  assert.deepEqual(await read("A"), { ...original, displayName: "工作机 A", revision: 2 });
  assert.equal((await run({ operation: "device-pause", nodeId: "A", expectedVersion: "2" })).ok, true);
  assert.equal(await registry.nodeOwner("A"), null);
  assert.equal(await registry.nodeOwner("B"), "alice");
  assert.equal((await read("A")).revocation, "complete");
  const introspect = async (token: string) =>
    (await (
      await keycloak.fetch(`${keycloakUrl}/realms/harness/protocol/openid-connect/token/introspect`, {
        method: "POST",
        body: new URLSearchParams({ client_id: "harness-center", token }),
      })
    ).json()) as { active: boolean };
  assert.equal((await introspect("device-A")).active, false);
  assert.equal((await introspect("device-B")).active, true);
  assert.equal((await run({ operation: "device-resume", nodeId: "A", expectedVersion: "3" })).ok, true);
  assert.equal((await introspect("device-A")).active, false, "resuming cannot revive the old session");
  keycloak.interactiveSession("alice", "A", keycloakUrl, "reapproved-A");
  assert.equal((await introspect("reapproved-A")).active, true);
  assert.equal((await run({ operation: "device-remove", nodeId: "A", expectedVersion: "4" })).ok, true);
  assert.equal((await read("A")).state, "removed");
  assert.equal((await introspect("reapproved-A")).active, false);
  await assert.rejects(run({ operation: "device-resume", nodeId: "A", expectedVersion: "5" }), {
    code: "device_removed",
  });
  user.signIn("person-admin");
  await assert.rejects(run({ operation: "node-register", nodeId: "A", personId: "bob", expectedVersion: "5" }), {
    code: "device_removed",
  });
  keycloak.interactiveSession("alice", "B", keycloakUrl, "old-B");
  keycloak.interactiveSession("bob", "B", keycloakUrl, "new-B");
  const transfer = await run({ operation: "node-register", nodeId: "B", personId: "bob", expectedVersion: "1" });
  assert.equal(transfer.ok, true);
  assert.deepEqual([(await read("B")).personId, (await read("B")).revision], ["bob", 2]);
  assert.equal(await registry.nodeOwner("B"), "bob");
  assert.equal((await introspect("old-B")).active, false);
  assert.equal((await introspect("new-B")).active, true);
  assert.equal((await introspect("reapproved-A")).active, false);
  user.signIn("bob", []);
  const list = await run({ operation: "device-list" });
  assert.equal((await run({ operation: "device-logout-all", expectedVersion: String(list.version) })).ok, true);
  assert.equal((await read("A")).state, "removed");
  assert.equal((await read("B")).state, "paused");
  assert.equal((await introspect("device-B")).active, false);
  assert.equal((await introspect("device-C")).active, false);
});

test("a different verified device login transfers ownership and revokes only the previous session", async (t) => {
  const user = keycloakUserRoot(),
    keycloak = fakeKeycloak();
  t.after(user.cleanup);
  keycloak.account("alice");
  keycloak.account("bob");
  keycloak.node("A", "alice");
  keycloak.node("B", "alice");
  keycloak.interactiveSession("alice", "A", keycloakUrl, "old-A");
  keycloak.interactiveSession("bob", "A", keycloakUrl, "new-A");
  keycloak.interactiveSession("alice", "B", keycloakUrl, "other-device");
  const oidc = createIdentitySession(user.root, { fetch: keycloak.fetch }),
    adapter = new KeycloakPolicyAdapter(
      { url: keycloakUrl, realm: keycloakRealm, resourceServerClientId: "harness-center" },
      keycloak.fetch,
    ),
    auth = {
      transportKind: "fleet-tls" as const,
      nodePrincipal: { nodeId: "A", personId: "alice" },
      humanAccessToken: "new-A",
    };
  const bound = await oidc.bind(auth);
  assert.equal(bound.nodePrincipal?.personId, "bob");
  assert.equal(bound.oidcPrincipal?.personId, "bob");
  assert.deepEqual(
    [(await adapter.readNode("center-token", "A"))!.personId, (await adapter.readNode("center-token", "A"))!.revision],
    ["bob", 2],
  );
  await assert.rejects(oidc.bind({ ...auth, humanAccessToken: "old-A" }), { code: "human_confirmation_required" });
  await oidc.bind(auth);
  assert.equal((await adapter.readNode("center-token", "A"))!.revision, 2, "the same login does not rewrite ownership");
  const otherDevice = await oidc.bind({
    ...auth,
    nodePrincipal: { nodeId: "B", personId: "alice" },
    humanAccessToken: "other-device",
  });
  assert.equal(otherDevice.oidcPrincipal?.personId, "alice", "another device's session stays active");
  assert.equal((await adapter.readNode("center-token", "B"))!.revision, 1);
});

test("device limits are stored with expectedVersion and only narrow center authorization", async (t) => {
  const user = keycloakUserRoot(),
    keycloak = fakeKeycloak();
  t.after(user.cleanup);
  keycloak.account("alice");
  keycloak.node("limited", "alice");
  keycloak.interactiveSession("alice", "limited", keycloakUrl, "device-limited");
  keycloak.permit("alice", "repo-a", ["task-complete"]);
  keycloak.permit("alice", "repo-a:task/task_1", ["task-complete"]);
  keycloak.permit("alice", "@fleet", ["task-complete"]);
  user.signIn("alice", []);
  const oidc = createIdentitySession(user.root, { fetch: keycloak.fetch }),
    adapter = new KeycloakPolicyAdapter(
      { url: keycloakUrl, realm: keycloakRealm, resourceServerClientId: "harness-center" },
      keycloak.fetch,
    ),
    admin = new AccessAdminService(oidc, user.root, { fetch: keycloak.fetch }),
    auth = await oidc.bind({
      transportKind: "fleet-tls",
      nodePrincipal: { nodeId: "limited", personId: "alice" },
      humanAccessToken: "device-limited",
    }),
    binding = await import("../src/daemon-host/daemon-host-binding.ts").then(async ({ binding }) => {
      const resolved = await binding(user.root, auth),
        center = async () => ({
          url: keycloakUrl,
          realm: keycloakRealm,
          clientId: "harness-center",
          accessToken: "center-token",
          provider: adapter,
        });
      return {
        ...resolved,
        keycloakAuthorization: {
          ...resolved.keycloakAuthorization!,
          center,
        },
      };
    }),
    evaluate = () =>
      import("../src/daemon-host/repo-cell-authorization.ts").then(({ evaluateRepoCellAction }) =>
        evaluateRepoCellAction({
          action: { kind: "task-complete", taskId: "task_1" },
          binding,
          actionId: "complete-limited-device",
          repoId: "repo-a",
          revision: 1,
          now: "2026-12-07T00:00:00.000Z",
          fetchPort: keycloak.fetch,
        }),
      );
  const initialDecision = await evaluate();
  assert.equal(initialDecision.outcome, "allowed", JSON.stringify(initialDecision));
  const write = (expectedVersion: string, forbiddenActions: string[]) =>
    admin.run({
      operationId: randomUUID(),
      operation: "device-limits-set",
      nodeId: "limited",
      expectedVersion,
      limits: { forbiddenActions, allowedRepositories: [], allowedWorkRefs: [] },
    });
  const concurrent = await Promise.all([write("1", ["task-complete"]), write("1", [])]);
  assert.equal(concurrent.filter((result) => result.outcome === "applied").length, 1);
  assert.equal(concurrent.filter((result) => result.outcome === "version_conflict").length, 1);
  const updated = await adapter.readNode("center-token", "limited");
  assert.equal(updated?.revision, 2);
  await write("2", ["task-complete"]);
  assert.equal((await evaluate()).outcome, "denied");
  const hostAction = await import("../src/daemon-host/host-action-authorization.ts").then(({ evaluateFleetAction }) =>
    evaluateFleetAction({
      kind: "task-complete",
      binding,
      actionId: "complete-limited-host-action",
      evaluatedAtCut: "canonical:1",
      repoId: "repo-a",
      entityRef: "task/task_1",
      fetchPort: keycloak.fetch,
    }),
  );
  assert.equal(hostAction.outcome, "denied");
  assert.ok(hostAction.reasonCodes.includes("device_action_forbidden"));
  await admin.run({
    operationId: randomUUID(),
    operation: "device-limits-set",
    nodeId: "limited",
    expectedVersion: "3",
    limits: { forbiddenActions: [], allowedRepositories: ["repo-b"], allowedWorkRefs: [] },
  });
  const unscopedHostAction = await import("../src/daemon-host/host-action-authorization.ts").then(
    ({ evaluateFleetAction }) =>
      evaluateFleetAction({
        kind: "task-complete",
        binding,
        actionId: "complete-unscoped-host-action",
        evaluatedAtCut: "canonical:1",
        fetchPort: keycloak.fetch,
      }),
  );
  assert.equal(unscopedHostAction.outcome, "denied");
  assert.ok(unscopedHostAction.reasonCodes.includes("device_repository_forbidden"));
  await assert.rejects(
    admin.run(
      {
        operationId: randomUUID(),
        operation: "device-limits-set",
        nodeId: "limited",
        expectedVersion: "2",
        limits: { forbiddenActions: [], allowedRepositories: [], allowedWorkRefs: [] },
      },
      "alice",
    ),
    { code: "unattended_device_limits_forbidden" },
  );
});

test("revocation failure blocks the device before settlement, and an explicit new request can finish it", async (t) => {
  const user = keycloakUserRoot(),
    keycloak = fakeKeycloak();
  t.after(user.cleanup);
  keycloak.account("alice");
  keycloak.node("A", "alice");
  keycloak.interactiveSession("alice", "A", keycloakUrl, "device-A");
  user.signIn("alice", []);
  let fail = true;
  const fetchPort: typeof fetch = (input, init) =>
      fail && init?.method === "DELETE" && String(input).includes("/consents/")
        ? Promise.resolve(new Response(null, { status: 503 }))
        : keycloak.fetch(input, init),
    admin = new AccessAdminService(createIdentitySession(user.root, { fetch: fetchPort }), user.root, {
      fetch: fetchPort,
    }),
    operationId = randomUUID();
  await assert.rejects(admin.run({ operationId, operation: "device-pause", nodeId: "A", expectedVersion: "1" }), {
    code: "keycloak_admin_rejected",
  });
  const pending = (await admin.run({ operation: "device-list" })).nodes as KeycloakNode[];
  assert.deepEqual([pending[0]!.state, pending[0]!.revocation, pending[0]!.revision], ["paused", "pending", 2]);
  await assert.rejects(
    admin.run({ operationId: randomUUID(), operation: "device-resume", nodeId: "A", expectedVersion: "2" }),
    { code: "access_operation_unsettled" },
  );
  fail = false;
  assert.equal(
    (await admin.run({ operationId: randomUUID(), operation: "device-pause", nodeId: "A", expectedVersion: "2" })).ok,
    true,
  );
  assert.equal(((await admin.run({ operation: "device-list" })).nodes as KeycloakNode[])[0]!.revocation, "complete");
});

test("real center CLI lists and changes only the current person's versioned devices", async (t) => {
  const user = keycloakUserRoot(),
    served = await serveKeycloak();
  served.bind(user.root);
  served.keycloak.account("alice");
  served.keycloak.node("A", "alice");
  served.keycloak.node("B", "alice");
  served.keycloak.node("C", "bob");
  user.signIn("alice", []);
  const oidc = createIdentitySession(user.root),
    host = await openDaemonHost({ userRoot: user.root, daemonId: "device-cli", oidc });
  const transport = createUnixSocketTransportServer({
    daemonId: "device-cli",
    socketPath: localUserDaemonEndpoint(user.root, "device-cli"),
    createProtocolServer: (authContext, emit) =>
      createJsonRpcProtocolServer({
        host,
        build: { commit: null },
        authContext,
        emit,
        sessionPrincipal: async () => (await oidc.bind({ transportKind: "unix-socket" })).oidcPrincipal,
      }),
  });
  await transport.start();
  t.after(async () => {
    await transport.stop();
    await host.close();
    await served.close();
    user.cleanup();
  });
  const invoke = async (operation: string, flags: string[] = []) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HARNESS_")));
    const child = spawn(
      process.execPath,
      [
        path.resolve("packages/cli/src/index.ts"),
        "--root",
        user.root,
        "--json",
        "bootstrap",
        "--operation",
        operation,
        ...flags,
      ],
      {
        env: { ...env, HARNESS_DAEMON_USER_ROOT: user.root, HARNESS_DAEMON_ID: "device-cli" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    assert.equal(code, 0, stdout + stderr);
    return JSON.parse(stdout);
  };
  const listed = await invoke("device-list");
  assert.deepEqual(
    listed.nodes.map((node: KeycloakNode) => node.nodeId),
    ["A", "B"],
  );
  for (const [operation, version] of [
    ["device-pause", "1"],
    ["device-resume", "2"],
    ["device-remove", "3"],
  ]) {
    const receipt = await invoke(operation!, [
      "--node-id",
      "A",
      "--expected-version",
      version!,
      "--operation-id",
      randomUUID(),
    ]);
    assert.equal(receipt.outcome, "applied");
  }
  const final = await invoke("device-list");
  assert.deepEqual(
    final.nodes.map((node: KeycloakNode) => [node.nodeId, node.state]),
    [
      ["A", "removed"],
      ["B", "active"],
    ],
  );
});
