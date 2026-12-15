// harness-test-tier: integration
// dec_F01770FD0DCF72683B7C4C7A47/CH5–CH7: one person's independently revocable devices.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import { type KeycloakNode, KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { deriveBasePolicyGroups, type DeviceLoginRequest, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { type AccessAdminRequest, AccessAdminService } from "../src/daemon-host/access-admin-service.ts";
import { managedRbacReceiptJournal } from "../src/daemon-host/access-admin-state.ts";
import {
  createIdentitySession as createIdentitySession_2,
  daemonOidcCenterSelections,
} from "../src/daemon-host/authorization-provider.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { identityNodeRegistry } from "../src/daemon-host/fleet-center-admission.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { reportFleetDeviceLogin } from "../src/daemon-host/fleet/peer.ts";
import { createIdentitySession as createIdentitySession_1 } from "../src/daemon-host/identity-session.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { type RunningDaemon, startDaemon } from "../src/daemon-host/runtime.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { git, initRepo } from "./fleet-runtime-recovery.fixtures.ts";
import { fleetNodeOwners } from "./fleet-store.fixture.ts";
import { fleetFixture } from "./fleet-tls-session.fixture.ts";
import {
  fakeKeycloak,
  identitySessionStore,
  keycloakRealm,
  keycloakUrl,
  keycloakUserRoot,
  serveKeycloak,
  signInAt,
} from "./keycloak.fixtures.ts";
import { registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";

// --- Original host: access-admin-authority.integration.test.ts ---
describe("access-admin-authority", () => {
  const createIdentitySession = createIdentitySession_1;
  test("registered edges read only their current repository's member directory without a local Keycloak center", async (t) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-edge-member-directory-"))),
      userRoot = path.join(root, "center"),
      edgeUserRoot = path.join(root, "edge"),
      keyPath = path.join(root, "center.key"),
      certPath = path.join(root, "center.crt"),
      repoIds = ["repo-a", "repo-b"],
      nodeId = "edge-node";
    const owners = await fleetNodeOwners({ userRoot, owners: { [nodeId]: "repo-admin" }, repoIds, grantAll: false });
    const open: {
      host?: Awaited<ReturnType<typeof openDaemonHost>>;
      edge?: RunningDaemon;
    } = {};
    t.after(async () => {
      await open.edge?.stop();
      await open.host?.close();
      await owners.close();
      removeTempRepository(root);
    });
    for (const repoId of repoIds) {
      const canonicalRoot = path.join(root, `center-${repoId}`);
      mkdirSync(path.join(canonicalRoot, "harness"), { recursive: true });
      initRepo(canonicalRoot);
      writeFileSync(
        path.join(canonicalRoot, "harness/harness.yaml"),
        "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings: {}\n",
      );
      git(canonicalRoot, "add", "harness");
      git(canonicalRoot, "commit", "-qm", "seed");
      registerBootstrappedDaemonRepo({ canonicalRoot, repoId, userRoot, createConvenienceLinks: false });
    }
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-subj",
        "/CN=localhost",
        "-days",
        "1",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    const session = createIdentitySession(userRoot);
    const host = await openDaemonHost({ userRoot, daemonId: "member-directory-center", oidc: session });
    open.host = host;
    await host.attachmentsSettled();

    owners.keycloak.account("repo-member");
    owners.keycloak.account("other-repo-member");
    const { provider, accessToken } = await session.center();
    await provider.syncBasePolicy(accessToken);
    const groups = await provider.readPolicyGroups(accessToken);
    for (const [groupId, resource, personId] of [
      ["admin", "repo-a", "repo-admin"],
      ["viewer", "repo-a", "repo-member"],
      ["viewer", "repo-b", "repo-admin"],
      ["contributor", "repo-b", "other-repo-member"],
    ] as const) {
      const userId = (await provider.findUserId(accessToken, personId))!;
      await provider.writeGrant(
        accessToken,
        { groupId, resource, userIds: [userId] },
        effectivePolicyGroupScopes(groups, groupId),
      );
    }
    owners.keycloak.account("center-operator");
    owners.keycloak.permit("center-operator", "repo-a", ["daemon-fleet-center-start"]);
    signInAt(userRoot, "center-operator");
    const listener = await host.fleet.startCenter(
      { port: 0, repoId: "repo-a", keyPath, certPath, quotaBytes: 64 * 1024 * 1024 },
      { transportKind: "unix-socket" },
    );
    assert.equal(listener.outcome, "applied");
    const machineCredential = owners.keycloak.node(nodeId, "repo-admin");
    const issuer = `${owners.url}/realms/${keycloakRealm}`,
      authority = { url: owners.url, realm: keycloakRealm, clientId: `harness-node-${nodeId}` },
      edgeRoot = (repoId: string) => path.join(root, `edge-${repoId}`);
    for (const repoId of repoIds) {
      const canonicalRoot = edgeRoot(repoId);
      mkdirSync(path.join(canonicalRoot, "harness"), { recursive: true });
      initRepo(canonicalRoot);
      writeFileSync(
        path.join(canonicalRoot, "harness/harness.yaml"),
        readFileSync(path.join(root, `center-${repoId}`, "harness/harness.yaml")),
      );
      writeFleetEdgeConfig(edgeUserRoot, repoId, {
        repoId,
        nodeId,
        host: "localhost",
        port: Number(listener.port),
        caPath: certPath,
        credential: machineCredential,
        quotaBytes: 1024,
        viewRoot: path.join(root, `view-${repoId}`),
      });
      registerBootstrappedDaemonRepo({
        canonicalRoot,
        repoId,
        mode: "remote-edge",
        userRoot: edgeUserRoot,
        createConvenienceLinks: false,
      });
      daemonOidcCenterSelections(edgeUserRoot).write(canonicalRoot, { issuer, authority });
    }
    const edgeSession = createIdentitySession(edgeUserRoot);
    function signIn(personId: string): void {
      owners.keycloak.interactiveSession(personId, nodeId, owners.url);
      identitySessionStore(edgeUserRoot, issuer, keycloakRealm).write(
        JSON.stringify({
          schema: "harness-oidc-session/v3",
          issuer,
          authority,
          loginTarget: edgeRoot("repo-a"),
          accessToken: `token-${personId}`,
          subject: personId,
          personId,
          expiresAt: Date.now() + 3_600_000,
          roles: [],
        }),
      );
    }
    signIn("repo-admin");
    const running = await startDaemon({
      userRoot: edgeUserRoot,
      daemonId: "member-directory-edge",
      buildSupersessionEnabled: false,
    });
    assert.ok("stop" in running);
    open.edge = running;
    const read = (repoId: string, rootDir?: string) =>
      requestDaemonJsonRpcAt(
        running.endpoint,
        "daemon.rbac.manage",
        { operation: "repository-members", repoId, ...(rootDir === undefined ? {} : { rootDir }) },
        1000,
        15_000,
      );
    assert.equal((await edgeSession.requireSession(edgeRoot("repo-a"))).personId, "repo-admin");
    assert.equal(existsSync(path.join(edgeUserRoot, "rbac/config.json")), false);
    assert.deepEqual(await read("repo-a"), {
      ok: true,
      personId: "repo-admin",
      isRepoAdmin: true,
      canManageFleetNodes: false,
      members: [
        { personId: "repo-admin", username: "repo-admin" },
        { personId: "repo-member", username: "repo-member" },
      ],
    });
    assert.deepEqual(await read("repo-b", edgeRoot("repo-a")), {
      ok: true,
      personId: "repo-admin",
      isRepoAdmin: false,
      canManageFleetNodes: false,
      members: [],
    });
    signIn("repo-member");
    assert.deepEqual(await read("repo-a"), {
      ok: true,
      personId: "repo-member",
      isRepoAdmin: false,
      canManageFleetNodes: false,
      members: [],
    });
    for (const method of ["repo.agenda.read", "repo.works.briefs.read", "repo.workspace.scope.read"]) {
      const result = await requestDaemonJsonRpcAt(
        running.endpoint,
        method,
        {
          repo: { repoId: "repo-a" },
          payload: {
            scopePersonId: "repo-admin",
            ...(method === "repo.workspace.scope.read" ? { rootTaskId: "task-cross-member" } : {}),
          },
        },
        1_000,
        15_000,
      );
      assert.equal(result.ok, false, method);
      assert.equal(result.code, "authorization_denied", `${method}: ${String(result.rejectionExplanation)}`);
    }
    assert.equal(existsSync(path.join(edgeUserRoot, "rbac/config.json")), false);

    await t.test("Fleet retirement previews and confirms at the bound center", async () => {
      const target = "retirement-target",
        credential = owners.keycloak.node(target, "other-repo-member"),
        adminPersonId = "fleet-admin";
      owners.keycloak.account(adminPersonId);
      const adminUserId = (await provider.findUserId(accessToken, adminPersonId))!;
      for (const [groupId, resource] of [
        ["admin", "@fleet"],
        ["contributor", "repo-a"],
      ] as const)
        await provider.writeGrant(
          accessToken,
          { groupId, resource, userIds: [adminUserId] },
          effectivePolicyGroupScopes(groups, groupId),
        );
      const unregister = (
        params: { confirm?: boolean; expectedVersion?: string; operationId?: string; force?: boolean } = {},
        repoId = "repo-a",
        targetNodeId = target,
      ) =>
        requestDaemonJsonRpcAt(
          running.endpoint,
          "daemon.rbac.manage",
          {
            operation: "node-unregister",
            repoId,
            rootDir: path.join(root, "unregistered"),
            nodeId: targetNodeId,
            ...params,
          },
          1000,
          15_000,
        );
      const journal = managedRbacReceiptJournal(userRoot);
      signIn(adminPersonId);
      assert.equal((await read("repo-a")).canManageFleetNodes, true);
      const preview = await unregister();
      assert.equal(preview.ok, true, JSON.stringify(preview));
      assert.equal(preview.dryRun, true);
      assert.equal(preview.nodeId, target);
      assert.equal(preview.expectedVersion, "1");
      assert.equal(await provider.authenticateNode(target, credential), true);
      assert.deepEqual(journal.read(), []);

      const confirmation = { confirm: true, expectedVersion: String(preview.expectedVersion) };
      for (const personId of ["repo-member", "repo-admin"]) {
        signIn(personId);
        assert.equal((await unregister()).code, "authorization_denied");
        assert.equal((await unregister(confirmation)).code, "authorization_denied");
      }
      assert.deepEqual(journal.read(), []);
      signIn(adminPersonId);
      assert.equal((await unregister({}, "repo-b")).code, "authorization_denied");
      assert.equal((await unregister({}, "unknown-repo")).code, "repo_namespace_unknown");
      assert.equal((await unregister({ confirm: true })).code, "access_request_invalid");
      assert.deepEqual(journal.read(), []);
      const conflict = await unregister({ ...confirmation, expectedVersion: "stale" });
      assert.equal(conflict.code, "version_conflict");
      assert.equal(conflict.currentVersion, preview.expectedVersion);
      assert.equal(await provider.authenticateNode(target, credential), true);

      const operationId = "edge-node-retirement";
      const receipt = await unregister({ ...confirmation, operationId });
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.equal(receipt.actor, adminPersonId);
      assert.equal(receipt.operationId, operationId);
      assert.equal(receipt.outcome, "applied");
      assert.equal((await provider.readNode(accessToken, target))?.state, "removed");
      assert.equal((await provider.readNode(accessToken, nodeId))?.state, "active");
      assert.equal(await provider.authenticateNode(target, credential), false);
      assert.equal((await unregister({ ...confirmation, operationId })).code, "access_operation_settled");
      assert.deepEqual(
        journal
          .read()
          .map((line) => JSON.parse(line))
          .filter((row) => row.operationId === operationId)
          .map(({ actor, phase }) => ({ actor, phase })),
        [
          { actor: adminPersonId, phase: "intent" },
          { actor: adminPersonId, phase: "settled" },
        ],
      );
      assert.deepEqual(managedRbacReceiptJournal(edgeUserRoot).read(), []);

      const selfPreview = await unregister({}, "repo-a", nodeId);
      assert.equal(selfPreview.online, true);
      const selfConfirm = { confirm: true, expectedVersion: String(selfPreview.expectedVersion) };
      assert.equal((await unregister(selfConfirm, "repo-a", nodeId)).code, "node_busy");
      const selfReceipt = await unregister(
        { ...selfConfirm, force: true, operationId: "retire-sending-node" },
        "repo-a",
        nodeId,
      );
      assert.equal(selfReceipt.outcome, "applied", JSON.stringify(selfReceipt));
      assert.equal((await provider.readNode(accessToken, nodeId))?.state, "removed");
      assert.equal(await provider.authenticateNode(nodeId, machineCredential), false);
    });
  });

  async function keycloakFixture(t: TestContext, fleetGrant = true) {
    const server = await serveKeycloak(),
      realm = server.keycloak,
      user = keycloakUserRoot();
    server.bind(user.root);
    const session = createIdentitySession(user.root),
      host = await openDaemonHost({ userRoot: user.root, daemonId: "admin-authority", oidc: session }),
      center = await session.center();
    t.after(async () => {
      await host.close();
      await server.close();
      user.cleanup();
    });
    for (const person of ["requester", "policy-admin", "role-admin"]) realm.account(person);
    await center.provider.syncBasePolicy(center.accessToken);
    const groups = await center.provider.readPolicyGroups(center.accessToken),
      adminScopes = effectivePolicyGroupScopes(groups, "admin"),
      policyUserId = (await center.provider.findUserId(center.accessToken, "policy-admin"))!;
    // Use the actual group/grant materialization, not a substituted authorization result.
    for (const resource of fleetGrant ? ["@fleet", "repo-a"] : ["repo-a"])
      await center.provider.writeGrant(
        center.accessToken,
        { groupId: "admin", resource, userIds: [policyUserId] },
        adminScopes,
      );
    const run = async (request: Parameters<typeof host.manageRbac>[0], socketOwner = false) =>
      host.manageRbac(
        { rootDir: user.root, ...request },
        await session.bind({
          transportKind: "unix-socket",
          ...(socketOwner ? { unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0 } } : {}),
        }),
      );
    user.signIn("requester", []);
    // Socket-owner transport admits creating a request; it does not manufacture an approver grant.
    const ownerUid = process.getuid?.() ?? 0,
      created = await host.manageRbac(
        { rootDir: user.root, operation: "permission-request-create", groupId: "viewer", resource: "repo-a" },
        { transportKind: "unix-socket", unixSocketOwnerBoundary: { ownerUid } },
      ),
      request = created.request as { requestId: string; version: number };
    return { ...user, realm, session, run, request };
  }

  test("Keycloak policy admin without the realm role approves a request and lists groups and grants", async (t) => {
    const f = await keycloakFixture(t);
    f.signIn("policy-admin", []);
    assert.deepEqual((await f.session.requireSession()).roles, []);
    assert.equal((await f.session.bootstrapStatus()).required, false);
    const listed = await f.run({ operation: "permission-request-list" });
    assert.equal(listed.canDecide, true);
    assert.equal((listed.requests as unknown[]).length, 1);
    const settled = await f.run({
      operation: "permission-request-decide",
      requestId: f.request.requestId,
      requestVersion: f.request.version,
      decision: "approve",
    });
    assert.equal((settled.request as { state: string }).state, "approved");
    const center = await f.session.center();
    assert.equal(
      (
        await center.provider.authorizePerson({
          adminAccessToken: center.accessToken,
          personId: "requester",
          action: "repository-read",
          resource: { kind: "repository", repoId: "repo-a" },
        })
      ).outcome,
      "allowed",
    );
    for (const operation of ["group-list", "grant-list"]) assert.equal((await f.run({ operation })).ok, true);
  });

  test("Keycloak realm role without policy grants cannot manage access or approve a request", async (t) => {
    const f = await keycloakFixture(t);
    f.signIn("role-admin", ["access-admin"]);
    for (const operation of ["group-list", "grant-list"])
      await assert.rejects(f.run({ operation }, true), { code: "authorization_denied" });
    await assert.rejects(
      f.session.invite({
        username: "invited",
        personId: "invited",
        displayName: "Invited",
        email: "invited@example.invalid",
      }),
      { code: "authorization_denied" },
    );
    await assert.rejects(
      f.session.configureAuthority(async () => ({ ok: true }), f.root),
      { code: "authorization_denied" },
    );
    assert.equal((await f.run({ operation: "permission-request-list" })).canDecide, false);
    await assert.rejects(
      f.run({
        operation: "permission-request-decide",
        requestId: f.request.requestId,
        requestVersion: f.request.version,
        decision: "approve",
      }),
      { code: "authorization_denied" },
    );
    t.diagnostic("VERIFIED role-only: group-list/grant-list/approval=authorization_denied (policy).");
  });

  test("repository admin sees and approves only its repository requests without a fleet grant", async (t) => {
    const f = await keycloakFixture(t, false);
    f.signIn("policy-admin", []);
    assert.equal((await f.session.bootstrapStatus()).required, true);
    const listed = await f.run({ operation: "permission-request-list" }, true);
    assert.equal(listed.canDecide, true);
    assert.equal((listed.requests as unknown[]).length, 1);
    const decision = {
      operation: "permission-request-decide",
      requestId: f.request.requestId,
      requestVersion: f.request.version,
      decision: "approve",
    };
    for (const operation of ["group-list", "grant-list"])
      await assert.rejects(f.run({ operation }, true), { code: "authorization_denied" });
    const settled = await f.run(decision);
    assert.equal((settled.request as { state: string }).state, "approved");
    t.diagnostic("VERIFIED repository-only: canDecide=true; approval=allowed; global administration=denied.");
  });

  for (const decision of ["approve", "reject"] as const) {
    test(`socket ownership and a legacy realm role cannot ${decision} without a policy grant`, async (t) => {
      const f = await keycloakFixture(t);
      f.signIn("role-admin", ["access-admin"]);
      await assert.rejects(
        f.run(
          {
            operation: "permission-request-decide",
            requestId: f.request.requestId,
            requestVersion: f.request.version,
            decision,
          },
          true,
        ),
        { code: "authorization_denied" },
      );
      assert.equal((await f.run({ operation: "permission-request-list" }, true)).canDecide, false);
    });

    test(`repository approval scope cannot be spoofed to ${decision} another repository's request`, async (t) => {
      const f = await keycloakFixture(t, false);
      f.signIn("requester", []);
      const created = await f.run(
          { operation: "permission-request-create", groupId: "viewer", resource: "repo-b" },
          true,
        ),
        foreign = created.request as { requestId: string; version: number };
      f.signIn("policy-admin", []);
      const listed = await f.run({ operation: "permission-request-list" }, true);
      assert.deepEqual(
        (listed.requests as { requestId: string }[]).map((row) => row.requestId),
        [f.request.requestId],
      );
      await assert.rejects(
        f.run(
          {
            operation: "permission-request-decide",
            requestId: foreign.requestId,
            requestVersion: foreign.version,
            decision,
            resource: "repo-a",
            repoId: "repo-a",
          },
          true,
        ),
        { code: "authorization_denied" },
      );
    });
  }

  test("a repository admin can reject an entity request through its repository ancestor", async (t) => {
    const f = await keycloakFixture(t, false);
    f.signIn("requester", []);
    const created = await f.run(
        {
          operation: "permission-request-create",
          groupId: "viewer",
          resource: "repo-a:task/task-test",
        },
        true,
      ),
      entity = created.request as { requestId: string; version: number };
    f.signIn("policy-admin", []);
    assert.equal((await f.run({ operation: "permission-request-list" })).canDecide, true);
    const result = await f.run({
      operation: "permission-request-decide",
      requestId: entity.requestId,
      requestVersion: entity.version,
      decision: "reject",
    });
    assert.equal((result.request as { state: string }).state, "rejected");
  });

  test("builtin owner reads real local policy and requests but cannot approve its own request", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-builtin-admin-authority-")),
      session = createIdentitySession(root),
      host = await openDaemonHost({ userRoot: root, daemonId: "builtin-admin-authority", oidc: session });
    t.after(async () => {
      await host.close();
      removeTempRepository(root);
    });
    await session.bootstrapAdmin({
      username: "owner",
      email: "owner@example.invalid",
      displayName: "Owner",
      password: "test-owner-password",
      personId: "person-owner",
    });
    const login = await session.begin("http://127.0.0.1:43123/callback"),
      response = await fetch(String(login.authorizationUrl), {
        method: "POST",
        body: new URLSearchParams({ username: "owner", password: "test-owner-password", state: String(login.state) }),
        redirect: "manual",
      }),
      callback = new URL(response.headers.get("location")!);
    await session.complete(callback.searchParams.get("code")!, String(login.state));
    assert.equal((await session.requireSession()).personId, "person-owner");
    const center = await session.center();
    await center.provider.claimRepositoryOwner(center.accessToken, "repo-a", "person-owner");
    assert.ok(effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin").includes("permission-request-decide"));
    assert.equal(
      (
        await center.provider.authorizePerson({
          adminAccessToken: center.accessToken,
          personId: "person-owner",
          action: "permission-request-decide",
          resource: { kind: "repository", repoId: "repo-a" },
        })
      ).outcome,
      "allowed",
    );
    const manage = (request: Record<string, unknown>) =>
      host.manageRbac(
        { rootDir: root, ...request },
        { transportKind: "unix-socket", unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0 } },
      );
    for (const operation of ["permission-request-list", "group-list", "grant-list"])
      assert.equal((await manage({ operation })).ok, true);
    const pending = await manage({ operation: "permission-request-create", groupId: "viewer", resource: "repo-a" });
    const request = pending.request as { requestId: string; version: number };
    await assert.rejects(
      manage({
        operation: "permission-request-decide",
        requestId: request.requestId,
        requestVersion: request.version,
        decision: "approve",
      }),
      { code: "authorization_denied" },
    );
    await assert.rejects(manage({ operation: "team-create", teamName: "Other people", operationId: "team-negative" }), {
      code: "identity_plugin_required",
    });
    t.diagnostic(
      "OBSERVED builtin: local policy and own requests are real; self approval denied; team creation requires plugin.",
    );
  });
});
// --- Consolidated from access-teams.integration.test.ts ---
describe("access-teams", () => {
  const createIdentitySession = createIdentitySession_2;
  test("work teams use native membership, reject stale edits, and do not grant business permissions", async (t) => {
    const kc = fakeKeycloak(),
      teamReads: string[] = [],
      countedFetch: typeof fetch = async (input, init) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          response = await kc.fetch(input, init),
          url = new URL(rawUrl);
        if (url.pathname.includes("/users") || url.pathname.includes("/groups"))
          teamReads.push(`${response.status} ${url.pathname}${url.search}`);
        return response;
      },
      user = keycloakUserRoot(),
      teamCleanup = user.cleanup,
      oidc = createIdentitySession(user.root, { fetch: kc.fetch }),
      admin = new AccessAdminService(oidc, user.root, { fetch: kc.fetch }),
      adapter = new KeycloakPolicyAdapter(
        { url: keycloakUrl, realm: keycloakRealm, resourceServerClientId: "harness-center" },
        countedFetch,
      ),
      run = (request: Parameters<typeof admin.run>[0]) => admin.run({ operationId: randomUUID(), ...request });
    t.after(teamCleanup);
    kc.account("alice");
    kc.accessAdmin();
    await adapter.syncBasePolicy("center-token");
    assert.equal((await run({ operation: "team-create", teamName: "Builders" })).outcome, "applied");
    const list = async () =>
      (await run({ operation: "team-list" })).teams as {
        id: string;
        name: string;
        version: string;
        personIds: string[];
      }[];
    const first = (await list())[0]!;
    assert.deepEqual(first.personIds, []);
    assert.equal(
      (await run({ operation: "team-member-add", teamId: first.id, personId: "alice", expectedVersion: first.version }))
        .outcome,
      "applied",
    );
    teamReads.length = 0;
    const firstReadStartedAt = performance.now(),
      firstTeams = await adapter.readPersonTeams("center-token", "alice"),
      firstReadElapsedMs = performance.now() - firstReadStartedAt,
      firstReadRequests = [...teamReads];
    assert.deepEqual(firstTeams, [first.id]);
    assert.equal(firstReadRequests.filter((request) => request.includes("/users?q=")).length, 1);
    assert.equal(firstReadRequests.filter((request) => request.includes("/groups?")).length, 1);
    teamReads.length = 0;
    const stale = await run({ operation: "team-delete", teamId: first.id, expectedVersion: first.version });
    assert.equal(stale.code, "version_conflict");
    assert.equal(
      (
        await adapter.authorize({
          userAccessToken: "token-alice",
          action: "task-start",
          resource: { kind: "repository", repoId: "repo-a" },
        })
      ).outcome,
      "denied",
    );
    const second = (await list())[0]!;
    assert.deepEqual(second.personIds, ["alice"]);
    assert.equal(
      (
        await run({
          operation: "team-member-remove",
          teamId: first.id,
          personId: "alice",
          expectedVersion: second.version,
        })
      ).outcome,
      "applied",
    );
    const secondAdapter = new KeycloakPolicyAdapter(
      { url: keycloakUrl, realm: keycloakRealm, resourceServerClientId: "harness-center" },
      countedFetch,
    );
    const secondReadStartedAt = performance.now(),
      secondTeams = await secondAdapter.readPersonTeams("center-token", "alice"),
      secondReadElapsedMs = performance.now() - secondReadStartedAt,
      secondReadRequests = [...teamReads];
    assert.deepEqual(secondTeams, []);
    assert.equal(secondReadRequests.filter((request) => request.includes("/users?q=")).length, 0);
    assert.equal(secondReadRequests.filter((request) => request.includes("/groups?")).length, 1);
    console.log(
      JSON.stringify({
        perf: "readPersonTeams",
        fixture: "in-memory Keycloak (not production latency)",
        calls: [
          { elapsedMs: firstReadElapsedMs, requests: firstReadRequests },
          { elapsedMs: secondReadElapsedMs, requests: secondReadRequests },
        ],
      }),
    );
    let rejectNextGroupRead = true;
    const staleReads: string[] = [],
      staleFetch: typeof fetch = async (input, init) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          url = new URL(rawUrl);
        if (rejectNextGroupRead && url.pathname === "/admin/realms/harness/users/user-1/groups") {
          rejectNextGroupRead = false;
          staleReads.push(`404 ${url.pathname}${url.search}`);
          return new Response("{}", { status: 404 });
        }
        const response = await countedFetch(input, init);
        if (url.pathname.includes("/users") || url.pathname.includes("/groups"))
          staleReads.push(`${response.status} ${url.pathname}${url.search}`);
        return response;
      },
      staleAdapter = new KeycloakPolicyAdapter(
        { url: keycloakUrl, realm: keycloakRealm, resourceServerClientId: "harness-center" },
        staleFetch,
      );
    await assert.rejects(staleAdapter.readPersonTeams("center-token", "alice"), { status: 404 });
    assert.deepEqual(
      staleReads.map((request) => request.split(" ")[0]),
      ["200", "404"],
      "stale user identifiers fail the current request without retry",
    );
    staleReads.length = 0;
    assert.deepEqual(await staleAdapter.readPersonTeams("center-token", "alice"), []);
    assert.equal(staleReads.filter((request) => request.includes("/users?q=")).length, 1);
    assert.equal(staleReads.filter((request) => request.includes("/groups?")).length, 1);
    const third = (await list())[0]!;
    assert.equal(
      (await run({ operation: "team-update", teamId: third.id, teamName: "Reviewers", expectedVersion: third.version }))
        .outcome,
      "applied",
    );
    const last = (await list())[0]!;
    assert.equal(last.name, "Reviewers");
    assert.equal(
      (await run({ operation: "team-delete", teamId: last.id, expectedVersion: last.version })).outcome,
      "applied",
    );
    assert.deepEqual(await list(), []);
  });
});
// --- Consolidated from device-login-notices.integration.test.ts ---
describe("device-login-notices", () => {
  const createIdentitySession = createIdentitySession_1;
  test(
    "two nodes concurrently requesting device login each appear as a separate GUI session item",
    { timeout: 30_000 },
    async (t) => {
      const fixture = await fleetFixture(t, undefined, "standard", false);
      let now = Date.now();
      const service = createIdentitySession(fixture.userRoot, { now: () => now });
      const center = await fixture.hold(
        listenFleetTls({
          host: fixture.host,
          stateRoot: path.join(fixture.root, "notice-center"),
          key: fixture.key,
          cert: fixture.cert,
          authenticate: (nodeId, credential) =>
            ["node-one", "node-two"].includes(nodeId) && credential === "machine-secret",
          nodeOwner: () => "person-owner",
          deviceLoginNotice: (nodeId, personId, notice) => service.receiveDeviceNotice(nodeId, personId, notice),
        }),
      );
      const peer = { port: center.port, ca: fixture.cert, credential: "machine-secret" };
      const first = { userCode: "AAAA-BBBB", createdAt: now, expiresAt: now + 60_000, pending: true };
      const second = { ...first, userCode: "CCCC-DDDD", expiresAt: now + 120_000 };
      await Promise.all([
        reportFleetDeviceLogin({ ...peer, nodeId: "node-one" }, first),
        reportFleetDeviceLogin({ ...peer, nodeId: "node-two" }, second),
      ]);
      const session = await service.status();
      const requests = session.deviceLoginRequests as readonly DeviceLoginRequest[];
      assert.equal(requests.length, 2);
      assert.deepEqual(requests.map((item) => item.nodeId).sort(), ["node-one", "node-two"]);
      assert.equal(JSON.stringify(session).includes("device_code"), false);
      assert.equal(
        new URL(String((await service.deviceApproval(first.userCode)).authorizationUrl)).searchParams.get("user_code"),
        first.userCode,
      );
      await assert.rejects(
        reportFleetDeviceLogin({ ...peer, nodeId: "node-one", credential: "wrong" }, first),
        /authentication_failed/,
      );
      signInAt(fixture.userRoot, "other-person");
      assert.deepEqual((await service.status()).deviceLoginRequests, []);
      await assert.rejects(service.deviceApproval(first.userCode), /no longer pending/);
      signInAt(fixture.userRoot, "person-owner");
      await reportFleetDeviceLogin({ ...peer, nodeId: "node-one" }, { ...first, pending: false });
      assert.equal((await service.status()).deviceLoginRequests instanceof Array, true);
      assert.equal(((await service.status()).deviceLoginRequests as readonly DeviceLoginRequest[]).length, 1);
      now = second.expiresAt;
      assert.deepEqual((await service.status()).deviceLoginRequests, []);
      await assert.rejects(service.deviceApproval(second.userCode), /no longer pending/);
    },
  );
});
// --- Consolidated from device-management.integration.test.ts ---
describe("device-management", () => {
  const createIdentitySession = createIdentitySession_2;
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
      registry = identityNodeRegistry(async () => ({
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
      [
        (await adapter.readNode("center-token", "A"))!.personId,
        (await adapter.readNode("center-token", "A"))!.revision,
      ],
      ["bob", 2],
    );
    await assert.rejects(oidc.bind({ ...auth, humanAccessToken: "old-A" }), { code: "human_confirmation_required" });
    await oidc.bind(auth);
    assert.equal(
      (await adapter.readNode("center-token", "A"))!.revision,
      2,
      "the same login does not rewrite ownership",
    );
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
          identityAuthorization: {
            ...resolved.identityAuthorization!,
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
});
