// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  realpathSync,
  symlinkSync,
  readdirSync,
} from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { createIdentitySession } from "../src/daemon-host/identity-session.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  INITIAL_SETTINGS_V1,
  resolveHarnessLayout,
} from "@harness-anything/kernel";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createIdentitySession as __s1_createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import {
  registerBootstrappedDaemonRepo,
  registerSettledBootstrappedDaemonRepo,
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { initRepo } from "./task-surface.fixtures.ts";
import { connect } from "node:tls";
import { fleetCenterConfigPath } from "../src/daemon-host/fleet-center-config.ts";
import { nodeAutoClaimConfigPath } from "../src/daemon-host/node-auto-claim-config.ts";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import { createPresetProcessService } from "@harness-anything/preset";
import {
  defaultUnixSocketPath,
  localUserDaemonEndpoint,
  perUserSocketRoot,
  resolveLocalDaemonTarget,
} from "../src/daemon-host/client/local-daemon-target.ts";
import { daemonRequestLogPath } from "../src/daemon-host/request-log.ts";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { once } from "node:events";
import { createServer as __s5_createServer } from "node:net";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
  canonicalRoot as __s5_canonicalRoot,
  workspaceId as __s5_workspaceId,
} from "@harness-anything/daemon/internal/protocol/daemon-protocol-identifiers";
import {
  createJsonRpcProtocolServer,
  localUserDaemonEndpoint as __s5_localUserDaemonEndpoint,
} from "@harness-anything/daemon/client";
import { makeTaskEventReader } from "@harness-anything/storage";
import { createLocalGuiServiceBridge } from "../../gui/src/main/local-composition-root.ts";
import { startBrowserGuiFixture } from "../../cli/test/gui-browser-broker.fixture.ts";

describe("oidc-edge-login-trust.integration.test.ts", () => {
  test("edge device login trusts only the invitation's self-signed Keycloak certificate", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-login-trust-"));
    t.after(() => removeTempRepository(root));
    mkdirSync(path.join(root, "rbac"), { recursive: true });
    writeFileSync(
      path.join(root, "rbac", "config.json"),
      JSON.stringify({ schema: "harness-managed-rbac/v1", mode: "external" }),
    );
    const certificate = (name: string) => {
      const keyFile = path.join(root, `${name}.key`),
        certFile = path.join(root, `${name}.pem`);
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          keyFile,
          "-out",
          certFile,
          "-subj",
          "/CN=localhost",
          "-days",
          "1",
          "-addext",
          "subjectAltName=DNS:localhost",
        ],
        { stdio: "ignore" },
      );
      return { key: readFileSync(keyFile), cert: readFileSync(certFile, "utf8") };
    };
    let tokenRequests = 0;
    const upstreamHosts = new Set<string>(),
      tlsServernames = new Set<string>();
    const listener = certificate("keycloak"),
      wrong = certificate("other"),
      defaultRoots: string[] = [],
      server = createServer(listener, (request, response) => {
        if (request.headers.host) upstreamHosts.add(request.headers.host);
        const servername = (request.socket as typeof request.socket & { readonly servername?: string }).servername;
        if (servername) tlsServernames.add(servername);
        if (request.url?.endsWith("/token")) tokenRequests += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            request.url?.endsWith("/.well-known/openid-configuration")
              ? { issuer: `https://${request.headers.host}/realms/harness` }
              : request.url?.endsWith("/auth/device")
                ? {
                    device_code: "private-device",
                    user_code: "ABCD-EFGH",
                    verification_uri: "https://localhost/realms/harness/device",
                    expires_in: 600,
                    interval: 5,
                  }
                : request.url?.endsWith("/token")
                  ? {
                      access_token: `x.${Buffer.from(JSON.stringify({ iss: `https://${request.headers.host}/realms/harness`, exp: Math.ceil((Date.now() + 3_600_000) / 1_000) })).toString("base64url")}.x`,
                      refresh_token: "private-refresh",
                      expires_in: 300,
                      refresh_expires_in: 600,
                    }
                  : { sub: "person-one", harness_person_id: "person-one" },
          ),
        );
      });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    const address = server.address();
    assert.ok(address && typeof address === "object");
    let now = 0,
      managedVerificationUrl: string | undefined;
    const authority = {
        url: `https://localhost:${address.port}`,
        realm: "harness",
        clientId: "harness-node-one",
      },
      loginTarget = root,
      service = createIdentitySession(root, {
        now: () => now,
        defaultCaCertificates: () => defaultRoots,
        loginAuthority: async () => authority,
      });
    t.after(async () => {
      if (!managedVerificationUrl) return;
      now = Number.MAX_SAFE_INTEGER;
      await assert.rejects(service.pollDevice(), { code: "oidc_device_expired" });
    });

    await assert.rejects(service.beginDevice(loginTarget, authority), { code: "keycloak_tls_certificate_error" });
    await assert.rejects(
      service.beginDevice(loginTarget, {
        ...authority,
        url: `https://127.0.0.1:${address.port}`,
        certificate: listener.cert,
      }),
      { code: "keycloak_tls_certificate_error" },
      "an invitation CA does not bypass listener hostname verification",
    );
    const accepted = await service.beginDevice(loginTarget, {
      ...authority,
      browserUrl: authority.url,
      certificate: listener.cert,
    });
    assert.equal(accepted.userCode, "ABCD-EFGH");
    managedVerificationUrl = String(accepted.managedVerificationUri);
    const managedPage = await fetch(managedVerificationUrl);
    assert.equal(managedPage.status, 200);
    assert.ok(upstreamHosts.has(`localhost:${address.port}`), "the gateway preserves the issuer Host authority");
    assert.ok(tlsServernames.has("localhost"), "the gateway preserves the issuer TLS server name");
    now = 5_000;
    assert.equal(
      (await service.pollDevice()).authenticated,
      true,
      "userinfo must trust only the invitation certificate too",
    );
    await assert.rejects(
      service.requireAccessManagement(loginTarget),
      { code: "authorization_denied" },
      "management must reach the pinned authority and deny its missing grant without needing a local center secret",
    );
    managedVerificationUrl = undefined;
    await assert.rejects(fetch(String(accepted.managedVerificationUri)), /fetch failed/u);
    now = 280_000;
    assert.equal(
      (await service.status(loginTarget)).authenticated,
      true,
      "a private-CA session renews without environment CA setup",
    );
    assert.equal(tokenRequests, 3, "device exchange, policy authorization and refresh all use the invitation CA");
    await assert.rejects(service.beginDevice(loginTarget, { ...authority, certificate: wrong.cert }), {
      code: "keycloak_tls_certificate_error",
    });

    defaultRoots.push(listener.cert);
    const publicTrustLogin = await service.beginDevice(loginTarget, authority);
    assert.equal(publicTrustLogin.pending, true, "a system-trusted listener works with no invite CA");
    now = 285_000;
    assert.equal((await service.pollDevice()).authenticated, true);
    now = 560_000;
    assert.equal(
      (await service.status(loginTarget)).authenticated,
      true,
      "a no-CA session renews through system trust",
    );
    assert.equal(tokenRequests, 5, "the public-trust login and its refresh use no invite CA");
  });
});

// Consolidated verbatim from packages/daemon/test/oidc-center-write.integration.test.ts
describe("oidc-center-write.integration.test.ts", () => {
  test("a local-center repository still writes after login to an edge center", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-center-write-")),
      userRoot = path.join(root, "user"),
      localRoot = path.join(root, "local"),
      edgeRoot = path.join(root, "edge"),
      local = await serveKeycloak(),
      edge = await serveKeycloak();
    t.after(async () => {
      await Promise.all([local.close(), edge.close()]);
      removeTempRepository(root);
    });
    mkdirSync(localRoot);
    mkdirSync(edgeRoot);
    initRepo(localRoot);
    registerBootstrappedDaemonRepo({
      userRoot,
      canonicalRoot: localRoot,
      repoId: "local-center-repo",
      createConvenienceLinks: false,
    });
    local.bind(userRoot);
    const centers = [
      { ...local, personId: "person-local" },
      { ...edge, personId: "person-edge" },
    ];
    for (const center of centers) {
      center.keycloak.account(center.personId);
      center.keycloak.permit(
        center.personId,
        "local-center-repo",
        effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
      );
    }
    const oidc = __s1_createIdentitySession(userRoot, {
      loginAuthority: async (target) => ({
        url: target === edgeRoot ? edge.url : local.url,
        realm: "harness",
        clientId: "harness-gui",
      }),
      fetch: async (input, init) => {
        const url = new URL(String(input)),
          center = centers.find((item) => item.url === url.origin)!;
        if (
          url.pathname.endsWith("/token") &&
          (init?.body as URLSearchParams).get("grant_type") === "authorization_code"
        ) {
          const token = `x.${Buffer.from(JSON.stringify({ iss: `${center.url}/realms/harness`, exp: Math.ceil((Date.now() + 3_600_000) / 1_000) })).toString("base64url")}.x`;
          center.keycloak.interactiveSession(center.personId, "gui", center.url, token, "harness-gui");
          return Response.json({
            access_token: token,
            refresh_token: token,
            expires_in: 3600,
            refresh_expires_in: 21600,
          });
        }
        return fetch(input, init);
      },
    });
    // Discovery must already know each canonical issuer before the authorization-code exchange.
    for (const center of centers)
      center.keycloak.interactiveSession(center.personId, "gui", center.url, `seed-${center.personId}`, "harness-gui");
    const signIn = async (target: string) => {
      const pending = await oidc.begin("http://127.0.0.1:43123/callback", target);
      await oidc.complete("code", String(pending.state));
    };
    await signIn(localRoot);
    const host = await openDaemonHost({ userRoot, daemonId: "oidc-centers", oidc, runtimeDiscover: () => [] });
    t.after(() => host.close());
    await host.attachmentsSettled();
    await signIn(edgeRoot);

    assert.equal((await oidc.status(localRoot)).personId, "person-local");
    assert.equal((await oidc.status(edgeRoot)).personId, "person-edge");

    const receipt = await host.run(
      "local-center-repo",
      { kind: "task-create", taskId: "task_after_edge_login", title: "Local write after edge login" },
      auth,
    );
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  });
});

// Consolidated verbatim from packages/daemon/test/host-keycloak-authorization.integration.test.ts
describe("host-keycloak-authorization.integration.test.ts", () => {
  test("center start uses the signed-in person's authority repository permission without a people roster", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-s6-host-auth-")),
      userRoot = path.join(root, "user"),
      repo = path.join(root, "repo"),
      realm = await serveKeycloak();
    let host: Awaited<ReturnType<typeof openDaemonHost>> | undefined = undefined;
    t.after(async () => {
      await host?.close();
      await realm.close();
      removeTempRepository(root);
    });
    mkdirSync(repo);
    execFileSync("git", ["init", "--quiet", repo]);
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=Host Test",
      "-c",
      "user.email=host@example.invalid",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "fixture",
    ]);
    await registerSettledBootstrappedDaemonRepo({ repoId: "authority", canonicalRoot: repo, userRoot });
    realm.bind(userRoot);
    realm.keycloak.account("person-admin");
    realm.keycloak.account("person-other");
    realm.keycloak.permit("person-admin", "authority", ["daemon-fleet-center-start"]);
    realm.keycloak.permit("person-other", "other", ["daemon-fleet-center-start"]);
    const keyPath = path.join(root, "key.pem"),
      certPath = path.join(root, "cert.pem");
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
    host = await openDaemonHost({ daemonId: "s6-host-auth", userRoot });
    // The authorized start requires a live cell. Identity checks can finish before recovery.
    await host.attachmentsSettled();
    const request = {
      port: 0,
      bind: "127.0.0.1",
      keyPath,
      certPath,
      repoId: "authority",
      quotaBytes: 64 * 1024 * 1024,
    };
    signInAt(userRoot, "person-other");
    await assert.rejects(host.fleet.startCenter(request, auth), { code: "authorization_denied" });
    // A local authored role cannot change the authority's decision.
    writeFileSync(
      path.join(repo, "harness", "people.yaml"),
      JSON.stringify({ schema: "harness-people/v1", people: [], roles: [] }),
    );
    await assert.rejects(host.fleet.startCenter(request, auth), { code: "authorization_denied" });
    const configFile = fleetCenterConfigPath(userRoot, "s6-host-auth");
    assert.equal(existsSync(configFile), false, "denied starts must not enable a listener");
    signInAt(userRoot, "person-admin");
    const result = await host.fleet.startCenter(request, auth);
    assert.equal(result.outcome, "applied");
    assert.ok(Number(result.port) > 0);
    assert.equal((result.authorizationDecision as { policyRef: string }).policyRef, "keycloak-policy@1");
    const enabled = readFileSync(configFile, "utf8");
    signInAt(userRoot, "person-other");
    await assert.rejects(host.fleet.startCenter({ ...request, quotaBytes: 1024 }, auth), {
      code: "authorization_denied",
    });
    assert.equal(readFileSync(configFile, "utf8"), enabled, "denied reconfiguration must not alter enabled intent");
    await new Promise<void>((resolve, reject) => {
      const socket = connect({
        host: "127.0.0.1",
        port: Number(result.port),
        ca: readFileSync(certPath),
        servername: "localhost",
      });
      socket.once("error", reject);
      socket.once("secureConnect", () => {
        socket.destroy();
        resolve();
      });
    });
  });

  test("node auto-claim policy is writable by the daemon socket owner only", async (t) => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-node-auto-claim-owner-")),
      host = await openDaemonHost({ daemonId: "node-auto-claim-owner", userRoot }),
      policy = {
        schema: "node-auto-claim/v1",
        enabled: false,
        allowedSources: { personIds: [], teamIds: [] },
        allowedAgentIds: [],
        maxConcurrent: 1,
      };
    t.after(async () => {
      await host.close();
      removeTempRepository(userRoot);
    });

    const configured = await host.configureNodeAutoClaim(policy, auth);
    assert.equal(configured.command, "daemon-auto-claim-configure");
    const stored = readFileSync(nodeAutoClaimConfigPath(userRoot), "utf8");
    assert.deepEqual(JSON.parse(stored), policy);

    const foreignSocketOwner = {
      ...auth,
      unixSocketOwnerBoundary: {
        ...auth.unixSocketOwnerBoundary,
        ownerUid: (process.getuid?.() ?? 0) + 1,
      },
    };
    await assert.rejects(host.configureNodeAutoClaim({ ...policy, maxConcurrent: 2 }, foreignSocketOwner), {
      code: "authentication_required",
    });
    assert.equal(readFileSync(nodeAutoClaimConfigPath(userRoot), "utf8"), stored);
  });
});

// Consolidated verbatim from packages/daemon/test/local-daemon-target.test.ts
describe("local-daemon-target.test.ts", () => {
  test("local daemon target resolves a v1 workspace after the shared registry reader upgrades it", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-v1-")),
      workspaceRoot = path.join(fixtureRoot, "workspace"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(workspaceRoot);
      mkdirSync(userRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify({
          schema: "harness-daemon-registry/v1",
          repos: [
            {
              repoId: "legacy",
              canonicalRoot: workspaceRoot,
              displayName: "Legacy",
              authoredBranch: "main",
              state: "enabled",
              registeredAt: "2026-07-07T00:00:00.000Z",
            },
          ],
        })}\n`,
      );

      const target = await resolveLocalDaemonTarget({ rootDir: workspaceRoot, userRoot, env: {} });
      const persisted = JSON.parse(readFileSync(path.join(userRoot, "registry.json"), "utf8")) as {
        schema: string;
        repos: Record<string, unknown>[];
      };

      assert.equal(target.repoId, "legacy");
      assert.equal(target.canonicalRoot, realpathSync.native(workspaceRoot));
      assert.equal(persisted.schema, "harness-daemon-registry/v2");
      assert.equal(persisted.repos[0]?.connectionId, "local");
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target matches a registry entry stored via a non-canonical alias path", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-alias-")),
      realParent = path.join(fixtureRoot, "real-parent"),
      aliasParent = path.join(fixtureRoot, "alias-parent"),
      workspaceRoot = path.join(realParent, "workspace"),
      aliasWorkspaceRoot = path.join(aliasParent, "workspace"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(workspaceRoot, { recursive: true });
      mkdirSync(userRoot, { recursive: true });
      symlinkSync(realParent, aliasParent, process.platform === "win32" ? "junction" : "dir");
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("aliased", aliasWorkspaceRoot)]), null, 2)}\n`,
      );

      const target = await resolveLocalDaemonTarget({ rootDir: workspaceRoot, userRoot, env: {} });
      assert.equal(target.repoId, "aliased");
      assert.equal(target.canonicalRoot, realpathSync.native(workspaceRoot));
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target resolves a registered workspace from its subdirectory", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const workspaceRoot = path.join(fixtureRoot, "workspace"),
      nestedRoot = path.join(workspaceRoot, "harness", "tasks"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(nestedRoot, { recursive: true });
      mkdirSync(userRoot, { recursive: true });
      const canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("workspace", canonicalWorkspaceRoot)]), null, 2)}\n`,
      );

      const target = await resolveLocalDaemonTarget({ rootDir: nestedRoot, userRoot, env: {} });

      assert.equal(target.repoId, "workspace");
      assert.equal(target.canonicalRoot, canonicalWorkspaceRoot);
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target chooses the deepest nested registered workspace", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const outerRoot = path.join(fixtureRoot, "outer"),
      innerRoot = path.join(outerRoot, "packages", "inner"),
      nestedRoot = path.join(innerRoot, "harness"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(nestedRoot, { recursive: true });
      mkdirSync(userRoot, { recursive: true });
      const canonicalOuterRoot = realpathSync.native(outerRoot),
        canonicalInnerRoot = realpathSync.native(innerRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("outer", canonicalOuterRoot), repo("inner", canonicalInnerRoot)]), null, 2)}\n`,
      );

      const target = await resolveLocalDaemonTarget({ rootDir: nestedRoot, userRoot, env: {} });

      assert.equal(target.repoId, "inner");
      assert.equal(target.canonicalRoot, canonicalInnerRoot);
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target rejects a disabled nested workspace instead of falling back to its enabled parent", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const outerRoot = path.join(fixtureRoot, "outer"),
      innerRoot = path.join(outerRoot, "packages", "inner"),
      nestedRoot = path.join(innerRoot, "harness"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(nestedRoot, { recursive: true });
      mkdirSync(userRoot, { recursive: true });
      const canonicalOuterRoot = realpathSync.native(outerRoot),
        canonicalInnerRoot = realpathSync.native(innerRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("outer", canonicalOuterRoot), repo("inner", canonicalInnerRoot, "disabled")]), null, 2)}\n`,
      );

      await assert.rejects(
        () => resolveLocalDaemonTarget({ rootDir: nestedRoot, userRoot, env: {} }),
        /workspace is blocked by disabled repoId "inner" at .*ha repo unbind inner to remove it/u,
      );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target honors an explicit root instead of the process working directory", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const outerRoot = path.join(fixtureRoot, "outer"),
      innerRoot = path.join(outerRoot, "packages", "inner"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(innerRoot, { recursive: true });
      mkdirSync(userRoot, { recursive: true });
      const canonicalOuterRoot = realpathSync.native(outerRoot),
        canonicalInnerRoot = realpathSync.native(innerRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("outer", canonicalOuterRoot), repo("inner", canonicalInnerRoot)]), null, 2)}\n`,
      );
      const parsed = parseThinCommand(["--root", outerRoot, "task", "list"], innerRoot);
      assert.equal(parsed.ok, true, JSON.stringify(parsed));
      if (!parsed.ok) return;

      const target = await resolveLocalDaemonTarget({ rootDir: parsed.command.rootDir, userRoot, env: {} });

      assert.equal(target.repoId, "outer");
      assert.equal(target.canonicalRoot, canonicalOuterRoot);
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target ignores an environment repo id from another registered workspace", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const firstRoot = path.join(fixtureRoot, "first"),
      secondRoot = path.join(fixtureRoot, "second"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(firstRoot, { recursive: true });
      mkdirSync(secondRoot);
      mkdirSync(userRoot);
      const canonicalFirstRoot = realpathSync.native(firstRoot),
        canonicalSecondRoot = realpathSync.native(secondRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("first", canonicalFirstRoot), repo("second", canonicalSecondRoot)]), null, 2)}\n`,
      );

      const target = await resolveLocalDaemonTarget({
        rootDir: firstRoot,
        userRoot,
        env: { HARNESS_DAEMON_REPO_ID: "second" },
      });

      assert.equal(target.repoId, "first");
      assert.equal(target.canonicalRoot, canonicalFirstRoot);
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon relay rejects a root outside the dispatched canonical root", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-relay-target-")),
      canonicalRoot = path.join(fixtureRoot, "workspace"),
      foreignRoot = path.join(fixtureRoot, "foreign"),
      userRoot = path.join(fixtureRoot, "user"),
      endpoint = path.join(perUserSocketRoot(), "r-000000000000000000000000.sock");
    try {
      mkdirSync(canonicalRoot);
      mkdirSync(foreignRoot);
      mkdirSync(userRoot);
      assert.equal(existsSync(endpoint), false);
      await assert.rejects(
        () =>
          resolveLocalDaemonTarget({
            rootDir: foreignRoot,
            userRoot,
            env: {
              HARNESS_CANONICAL_ROOT: realpathSync.native(canonicalRoot),
              HARNESS_DAEMON_REPO_ID: "unregistered-a",
              HARNESS_DAEMON_RELAY: "1",
              HARNESS_DAEMON_ENDPOINT: endpoint,
            },
          }),
        (error: unknown) => {
          assert.equal((error as { readonly code?: string }).code, "daemon_target_conflict");
          assert.match((error as Error).message, /outside the dispatched canonical root/u);
          assert.equal((error as { readonly params?: { readonly route?: string } }).params?.route, "relay");
          return true;
        },
      );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  for (const remoteEdge of [false, true]) {
    test(`${remoteEdge ? "edge" : "local"} daemon relay resolves from the injected route when the host registry is unreadable`, async () => {
      const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-relay-unreadable-")),
        userRoot = path.join(fixtureRoot, "user"),
        workspaceRoot = path.join(fixtureRoot, "workspace"),
        workerRoot = path.join(workspaceRoot, ".worktrees", "worker"),
        endpoint = path.join(perUserSocketRoot(), "r-0123456789abcdef01234567.sock");
      try {
        mkdirSync(workerRoot, { recursive: true });
        const canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
        mkdirSync(userRoot);
        // A registry.json that is a directory fails every read for any uid: the resolver must not open it.
        mkdirSync(path.join(userRoot, "registry.json"));
        const target = await resolveLocalDaemonTarget({
          rootDir: workerRoot,
          userRoot,
          env: {
            HARNESS_DAEMON_RELAY: "1",
            HARNESS_DAEMON_REMOTE_EDGE: remoteEdge ? "1" : undefined,
            HARNESS_CANONICAL_ROOT: canonicalWorkspaceRoot,
            HARNESS_DAEMON_REPO_ID: "runtime-worker",
            HARNESS_DAEMON_ENDPOINT: endpoint,
          },
        });
        assert.deepEqual(target, {
          repoId: "runtime-worker",
          canonicalRoot: canonicalWorkspaceRoot,
          userRoot,
          daemonId: "default",
          socketPath: endpoint,
          ...(remoteEdge ? { remoteEdge: true } : {}),
        });
      } finally {
        removeTempRepository(fixtureRoot);
      }
    });
  }

  test("local daemon relay rejects a route missing its repo id or canonical root", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-relay-incomplete-")),
      userRoot = path.join(fixtureRoot, "user"),
      workspaceRoot = path.join(fixtureRoot, "workspace"),
      endpoint = path.join(perUserSocketRoot(), "r-0123456789abcdef01234567.sock");
    try {
      mkdirSync(workspaceRoot);
      const canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
      mkdirSync(userRoot);
      for (const env of [
        {
          HARNESS_DAEMON_RELAY: "1",
          HARNESS_CANONICAL_ROOT: canonicalWorkspaceRoot,
          HARNESS_DAEMON_ENDPOINT: endpoint,
        },
        {
          HARNESS_DAEMON_RELAY: "1",
          HARNESS_DAEMON_REPO_ID: "runtime-worker",
          HARNESS_DAEMON_ENDPOINT: endpoint,
        },
      ])
        await assert.rejects(
          () => resolveLocalDaemonTarget({ rootDir: workspaceRoot, userRoot, env }),
          (error: unknown) => {
            assert.equal((error as { readonly code?: string }).code, "daemon_target_conflict");
            assert.match((error as Error).message, /daemon_relay_route_required/u);
            return true;
          },
        );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon relay rejects a repo id override outside the dispatched scope", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-relay-scope-")),
      userRoot = path.join(fixtureRoot, "user"),
      workspaceRoot = path.join(fixtureRoot, "workspace"),
      endpoint = path.join(perUserSocketRoot(), "r-0123456789abcdef01234567.sock");
    try {
      mkdirSync(workspaceRoot);
      mkdirSync(userRoot);
      await assert.rejects(
        () =>
          resolveLocalDaemonTarget({
            rootDir: workspaceRoot,
            repoIdOverride: "other-repo",
            userRoot,
            env: {
              HARNESS_DAEMON_RELAY: "1",
              HARNESS_CANONICAL_ROOT: realpathSync.native(workspaceRoot),
              HARNESS_DAEMON_REPO_ID: "runtime-worker",
              HARNESS_DAEMON_ENDPOINT: endpoint,
            },
          }),
        (error: unknown) => {
          assert.equal((error as { readonly code?: string }).code, "daemon_target_conflict");
          assert.match((error as Error).message, /does not match the dispatched repo/u);
          return true;
        },
      );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target keeps a matching injected repo id", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const workspaceRoot = path.join(fixtureRoot, "workspace"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(workspaceRoot, { recursive: true });
      mkdirSync(userRoot);
      const canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("runtime-worker", canonicalWorkspaceRoot)]), null, 2)}\n`,
      );

      const target = await resolveLocalDaemonTarget({
        rootDir: workspaceRoot,
        userRoot,
        env: { HARNESS_DAEMON_REPO_ID: "runtime-worker" },
      });

      assert.equal(target.repoId, "runtime-worker");
      assert.equal(target.canonicalRoot, canonicalWorkspaceRoot);
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target keeps an explicit repo id override authoritative", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const firstRoot = path.join(fixtureRoot, "first"),
      secondRoot = path.join(fixtureRoot, "second"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(firstRoot, { recursive: true });
      mkdirSync(secondRoot);
      mkdirSync(userRoot);
      const canonicalFirstRoot = realpathSync.native(firstRoot),
        canonicalSecondRoot = realpathSync.native(secondRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("first", canonicalFirstRoot), repo("second", canonicalSecondRoot)]), null, 2)}\n`,
      );

      const target = await resolveLocalDaemonTarget({
        rootDir: firstRoot,
        repoIdOverride: "second",
        userRoot,
        env: {},
      });

      assert.equal(target.repoId, "second");
      assert.equal(target.canonicalRoot, canonicalSecondRoot);
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target rejects a path outside every registered workspace", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const workspaceRoot = path.join(fixtureRoot, "workspace"),
      unrelatedRoot = path.join(fixtureRoot, "unrelated"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(workspaceRoot);
      mkdirSync(unrelatedRoot);
      mkdirSync(userRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("workspace", realpathSync.native(workspaceRoot))]), null, 2)}\n`,
      );

      await assert.rejects(
        () => resolveLocalDaemonTarget({ rootDir: unrelatedRoot, userRoot, env: {} }),
        /workspace is not registered/u,
      );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target routes a repository worktree to the canonical workspace local layer", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-target-"));
    const workspaceRoot = path.join(fixtureRoot, "workspace"),
      worktreeRoot = path.join(workspaceRoot, ".worktrees", "feature"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(path.join(workspaceRoot, "harness"), { recursive: true });
      mkdirSync(path.join(worktreeRoot, "harness"), { recursive: true });
      mkdirSync(userRoot);
      writeFileSync(path.join(workspaceRoot, "harness", "harness.yaml"), "schema: harness-anything/v1\n");
      writeFileSync(path.join(worktreeRoot, "harness", "harness.yaml"), "schema: harness-anything/v1\n");
      const canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("workspace", canonicalWorkspaceRoot)]), null, 2)}\n`,
      );

      const target = await resolveLocalDaemonTarget({ rootDir: worktreeRoot, userRoot, env: {} });
      const layout = resolveHarnessLayout(target.canonicalRoot);
      const presetProcess = createPresetProcessService({
        rootDir: target.canonicalRoot,
        userRoot: path.join(layout.localRoot, "presets"),
        readSettings: () => INITIAL_SETTINGS_V1,
      });
      await presetProcess.close();

      assert.equal(target.canonicalRoot, canonicalWorkspaceRoot);
      assert.equal(layout.localRoot, path.join(canonicalWorkspaceRoot, ".harness"));
      assert.equal(layout.cacheRoot, path.join(canonicalWorkspaceRoot, ".harness", "cache"));
      assert.equal(
        daemonRequestLogPath(target.canonicalRoot),
        path.join(canonicalWorkspaceRoot, ".harness", "requests", "requests.jsonl"),
      );
      assert.equal(existsSync(path.join(canonicalWorkspaceRoot, ".harness", "preset-runs")), true);
      assert.equal(
        `${target.canonicalRoot}.harness-anything-writer.lock`,
        `${canonicalWorkspaceRoot}.harness-anything-writer.lock`,
      );
      assert.notEqual(layout.localRoot, path.join(realpathSync.native(worktreeRoot), ".harness"));
      assert.equal(existsSync(path.join(worktreeRoot, ".harness")), false);
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target keeps a matching injected endpoint across an isolated runtime temp directory", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-endpoint-")),
      workspaceRoot = path.join(fixtureRoot, "workspace"),
      userRoot = path.join(fixtureRoot, "user"),
      daemonId = "runtime-worker",
      derived = localUserDaemonEndpoint(userRoot, daemonId),
      endpoint = process.platform === "win32" ? derived : path.join(fixtureRoot, path.basename(derived));
    try {
      mkdirSync(workspaceRoot);
      mkdirSync(userRoot);
      const canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("runtime-worker", canonicalWorkspaceRoot)]), null, 2)}\n`,
      );
      const target = await resolveLocalDaemonTarget({
        rootDir: workspaceRoot,
        userRoot,
        daemonId,
        env: { HARNESS_DAEMON_ENDPOINT: endpoint, TMPDIR: path.join(fixtureRoot, "isolated-tmp") },
      });
      assert.equal(target.socketPath, endpoint);
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("workspace relay resolves a worktree under the dispatched canonical root", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-relay-")),
      userRoot = path.join(fixtureRoot, "user"),
      workspaceRoot = path.join(fixtureRoot, "workspace"),
      workerRoot = path.join(workspaceRoot, ".worktrees", "worker"),
      endpoint = path.join(perUserSocketRoot(), "r-0123456789abcdef01234567.sock");
    try {
      mkdirSync(workerRoot, { recursive: true });
      const canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
      mkdirSync(userRoot);
      // The registry names a different repo on purpose: the injected route, not this file, decides.
      writeFileSync(
        path.join(userRoot, "registry.json"),
        JSON.stringify(registry([repo("registered-elsewhere", canonicalWorkspaceRoot)])),
      );
      const target = await resolveLocalDaemonTarget({
        rootDir: workerRoot,
        userRoot,
        env: {
          HARNESS_DAEMON_RELAY: "1",
          HARNESS_CANONICAL_ROOT: canonicalWorkspaceRoot,
          HARNESS_DAEMON_REPO_ID: "runtime-worker",
          HARNESS_DAEMON_ENDPOINT: endpoint,
        },
      });
      assert.deepEqual(target, {
        repoId: "runtime-worker",
        canonicalRoot: canonicalWorkspaceRoot,
        userRoot,
        daemonId: "default",
        socketPath: endpoint,
      });
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("workspace relay rejects a missing endpoint instead of deriving a fallback socket", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-relay-missing-")),
      userRoot = path.join(fixtureRoot, "user"),
      workspaceRoot = path.join(fixtureRoot, "workspace");
    try {
      mkdirSync(workspaceRoot);
      mkdirSync(userRoot);
      // No registry is written: a relayed route is complete without one, and the missing endpoint
      // must be refused before any host lookup instead of falling back to the implicit user socket.
      await assert.rejects(
        () =>
          resolveLocalDaemonTarget({
            rootDir: workspaceRoot,
            userRoot,
            env: {
              HARNESS_DAEMON_RELAY: "1",
              HARNESS_CANONICAL_ROOT: workspaceRoot,
              HARNESS_DAEMON_REPO_ID: "runtime-worker",
            },
          }),
        (error: unknown) => {
          assert.equal((error as { readonly code?: string }).code, "daemon_target_conflict");
          assert.match((error as Error).message, /HARNESS_DAEMON_ENDPOINT is not set/u);
          assert.deepEqual((error as { readonly params?: unknown }).params, {
            route: "relay",
            reason: "HARNESS_DAEMON_ENDPOINT is not set",
            endpoint: null,
            userRoot,
            daemonId: "default",
            repoId: "runtime-worker",
            canonicalRoot: workspaceRoot,
          });
          return true;
        },
      );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("workspace relay rejects an endpoint that is not this dispatch's relay socket", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-relay-foreign-")),
      userRoot = path.join(fixtureRoot, "user"),
      workspaceRoot = path.join(fixtureRoot, "workspace"),
      foreignEndpoint = path.join(fixtureRoot, ".harness", "r-0123456789abcdef01234567.sock");
    try {
      mkdirSync(workspaceRoot);
      mkdirSync(userRoot);
      await assert.rejects(
        () =>
          resolveLocalDaemonTarget({
            rootDir: workspaceRoot,
            userRoot,
            env: {
              HARNESS_DAEMON_RELAY: "1",
              HARNESS_CANONICAL_ROOT: realpathSync.native(workspaceRoot),
              HARNESS_DAEMON_REPO_ID: "runtime-worker",
              HARNESS_DAEMON_ENDPOINT: foreignEndpoint,
            },
          }),
        (error: unknown) => {
          assert.equal((error as { readonly code?: string }).code, "daemon_target_conflict");
          assert.match((error as Error).message, /per-dispatch relay socket/u);
          assert.equal((error as { readonly params?: { readonly route?: string } }).params?.route, "relay");
          return true;
        },
      );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target reports an unreadable registry instead of an unavailable daemon", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-registry-")),
      workspaceRoot = path.join(fixtureRoot, "workspace"),
      userRoot = path.join(fixtureRoot, "user");
    try {
      mkdirSync(workspaceRoot);
      mkdirSync(userRoot);
      // A registry.json that is a directory fails every read for any uid.
      mkdirSync(path.join(userRoot, "registry.json"));
      await assert.rejects(
        () => resolveLocalDaemonTarget({ rootDir: workspaceRoot, userRoot, env: {} }),
        (error: unknown) => {
          assert.equal((error as { readonly code?: string }).code, "daemon_registry_unreadable");
          assert.match((error as Error).message, /daemon registry at .*registry\.json could not be read/u);
          return true;
        },
      );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("local daemon target rejects an injected endpoint owned by another user root", async () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), "ha-local-daemon-conflict-")),
      workspaceRoot = path.join(fixtureRoot, "workspace"),
      userRoot = path.join(fixtureRoot, "isolated-user"),
      parentUserRoot = path.join(fixtureRoot, "parent-user"),
      daemonId = "isolated",
      endpoint = localUserDaemonEndpoint(parentUserRoot, "parent");
    try {
      mkdirSync(workspaceRoot);
      mkdirSync(userRoot);
      const canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
      writeFileSync(
        path.join(userRoot, "registry.json"),
        `${JSON.stringify(registry([repo("runtime-worker", canonicalWorkspaceRoot)]), null, 2)}\n`,
      );

      await assert.rejects(
        () =>
          resolveLocalDaemonTarget({
            rootDir: workspaceRoot,
            userRoot,
            daemonId,
            env: { HARNESS_DAEMON_ENDPOINT: endpoint },
          }),
        (error: unknown) => {
          assert.equal((error as { readonly code?: string }).code, "daemon_target_conflict");
          assert.deepEqual((error as { readonly params?: unknown }).params, {
            endpoint,
            expected: localUserDaemonEndpoint(userRoot, daemonId),
            userRoot,
            daemonId,
            repoId: "runtime-worker",
            canonicalRoot: canonicalWorkspaceRoot,
          });
          return true;
        },
      );
    } finally {
      removeTempRepository(fixtureRoot);
    }
  });

  test("defaultUnixSocketPath returns a named pipe on win32 and a per-user socket on POSIX", () => {
    assert.equal(
      defaultUnixSocketPath("attribution/123", 0, "win32"),
      "\\\\.\\pipe\\harness-anything-daemon-0-attribution-123",
    );
    assert.equal(
      defaultUnixSocketPath("attribution/123", 501, "linux"),
      path.join(perUserSocketRoot(501), "daemon-501-attribution-123.sock"),
    );
  });

  function repo(repoId: string, canonicalRoot: string, state = "enabled") {
    return {
      repoId,
      canonicalRoot,
      displayName: repoId,
      authoredBranch: "main",
      connectionId: "local",
      mode: "local",
      state,
      registeredAt: "2026-08-17T00:00:00.000Z",
    };
  }
  function registry(repos: readonly ReturnType<typeof repo>[]) {
    return {
      schema: "harness-daemon-registry/v2",
      connections: [{ id: "local", kind: "local", displayName: "This device", state: "enabled" }],
      repos,
    };
  }
});

// Consolidated verbatim from packages/daemon/test/local-root-attach.integration.test.ts
describe("local-root-attach.integration.test.ts", () => {
  const actor = { principal: { personId: "person-local-root" }, executor: null } as const;

  function entries(directory: string): readonly string[] {
    return existsSync(directory) ? readdirSync(directory).sort() : [];
  }

  test("attach and write a task under a renamed local root without creating .harness", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-local-root-attach-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(
        path.join(rootDir, "harness", "harness.yaml"),
        "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness.nosync\n",
      );
      const layout = resolveHarnessLayout(rootDir);
      assert.equal(layout.localRoot, path.join(rootDir, ".harness.nosync"));

      cell = await openRepoCell({
        repoId: workspaceId("local-root"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "local-root-test",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      const created = await cell.run(
        {
          kind: "task-create",
          taskId: "task_local_root",
          title: "Renamed local root",
          presetId: "standard-task",
          taskClass: "standard",
        },
        binding,
      );
      assert.equal(created.status, "accepted_durable", JSON.stringify(created));
      await waitForFixturePublication(cell, String(created.opId), binding);

      assert.deepEqual(entries(path.join(rootDir, ".harness")), []);
      assert.equal(existsSync(path.join(rootDir, ".harness")), false);
      assert.equal(existsSync(defaultLifecycleTaskProjectionPath(rootDir)), true);
      assert.equal(existsSync(path.join(layout.localRoot, "store")), true);
      assert.equal(existsSync(path.join(rootDir, ".harness", "cache", "task.sqlite")), false);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/local-unary-retry.integration.test.ts
describe("local-unary-retry.integration.test.ts", () => {
  // dec_89D06D7360CBEC09795F7B12EC/CH3: lose an applied receipt at the socket, after the
  // real writer accepted it. Every entry point retransmits the same request to that writer.
  test("CLI, Electron composition, and Browser broker replay one committed write after a lost receipt", async (t) => {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-unary-retry-"))),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      daemonId = "local-retry",
      repoId = __s5_workspaceId("local-retry"),
      socketPath = __s5_localUserDaemonEndpoint(userRoot, daemonId);
    t.after(() => removeTempRepository(parent));
    mkdirSync(rootDir);
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    initRepo(rootDir);
    registerBootstrappedDaemonRepo({
      userRoot,
      repoId,
      canonicalRoot: rootDir,
      displayName: "Local retry",
      mode: "local",
    });
    const cell = await openRepoCell({ repoId, rootDir: __s5_canonicalRoot(rootDir), ownerId: "local-retry" });
    const binding = withPolicyGroup(
      {
        actor: { principal: { personId: "local-retry-owner" }, executor: null },
        source: "local",
      },
      "admin",
    );
    const requests = new Map<string, unknown[]>();
    const server = __s5_createServer((socket) => {
      const rpc = createJsonRpcProtocolServer({
        host: {
          run: async (_repo: string, action: Parameters<typeof cell.run>[0]) => cell.run(action, binding),
        } as never,
        build: { loadedBuildId: null, commit: null, builtAt: null },
        authContext: { transportKind: "unix-socket" },
        emit: async () => undefined,
      });
      const lines = createInterface({ input: socket });
      socket.once("close", () => rpc.close());
      lines.on("line", (line) => {
        const request = JSON.parse(line);
        void rpc.handle(request).then(
          (response) => {
            if (request.method === "repo.task.create") {
              const key = request.params.payload.idempotencyKey,
                previous = requests.get(key) ?? [];
              requests.set(key, [...previous, request.params]);
              if (
                previous.length === 0 &&
                response &&
                "result" in response &&
                (response.result as { ok?: boolean }).ok === true
              ) {
                socket.destroy();
                return;
              }
            }
            socket.write(`${JSON.stringify(response)}\n`);
          },
          (error: Error) => socket.destroy(error),
        );
      });
      socket.on("error", () => socket.destroy());
    });
    const originalUserRoot = process.env.HARNESS_DAEMON_USER_ROOT,
      originalDaemonId = process.env.HARNESS_DAEMON_ID;
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    let broker: Awaited<ReturnType<typeof startBrowserGuiFixture>> | undefined;
    try {
      server.listen(socketPath);
      await once(server, "listening");
      broker = await startBrowserGuiFixture(parent, rootDir, "<!doctype html><title>Local retry</title>");
      const url = new URL(broker.url),
        token = new URLSearchParams(url.hash.slice(1)).get("access_token"),
        exec = promisify(execFile),
        electron = createLocalGuiServiceBridge();
      const { HARNESS_ACTOR: _testActor, ...operatorEnv } = process.env;
      const cli = await exec(
        process.execPath,
        [
          path.resolve("packages/cli/src/index.ts"),
          "--root",
          rootDir,
          "--json",
          "task",
          "create",
          "--title",
          "CLI retry",
          "--idempotency-key",
          "cli-retry",
        ],
        { env: operatorEnv },
      );
      assert.equal(JSON.parse(cli.stdout).ok, true, cli.stdout);
      const electronReply = await electron.invoke("repo.task.create", {
        repo: { repoId },
        payload: { title: "Electron retry", idempotencyKey: "electron-retry" },
      });
      assert.equal(electronReply.ok, true, JSON.stringify(electronReply));
      const response = await fetch(new URL("/rpc", url), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin },
        body: JSON.stringify({
          method: "repo.task.create",
          params: { repo: { repoId }, payload: { title: "Browser retry", idempotencyKey: "browser-retry" } },
        }),
      });
      assert.equal(response.status, 200);
      const browserReply = await response.json();
      assert.equal(browserReply.ok, true, JSON.stringify(browserReply));
      assert.deepEqual([...requests.keys()], ["cli-retry", "electron-retry", "browser-retry"]);
      for (const packets of requests.values()) {
        assert.equal(packets.length, 2);
        assert.deepEqual(packets[0], packets[1]);
      }
      const reader = makeTaskEventReader({ rootDir, repoId });
      try {
        assert.deepEqual(
          reader
            .read()
            .events.filter((event) => event.type === "task_bootstrapped")
            .map((event) => event.payload.task.title),
          ["CLI retry", "Electron retry", "Browser retry"],
        );
      } finally {
        await reader.drain();
      }
    } finally {
      await broker?.close();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await cell.close();
      if (originalUserRoot === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
      else process.env.HARNESS_DAEMON_USER_ROOT = originalUserRoot;
      if (originalDaemonId === undefined) delete process.env.HARNESS_DAEMON_ID;
      else process.env.HARNESS_DAEMON_ID = originalDaemonId;
    }
  });
});
