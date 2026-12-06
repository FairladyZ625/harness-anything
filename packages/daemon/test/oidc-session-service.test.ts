// harness-test-tier: fast
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { managedRbacSessionStore } from "@harness-anything/authorization/keycloak/managed-rbac-service";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { type OidcSessionPorts, type OidcLoginAuthority } from "@harness-anything/kernel";
import { evaluateKeycloakPerson } from "../src/daemon-host/repo-cell-authorization.ts";
import { fakeKeycloak } from "./keycloak.fixtures.ts";
import { localDefaultBinding } from "../src/daemon-host/daemon-host-binding.ts";
import type { DaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const sessionLifetimeSeconds = 21_600,
  accessTokenSeconds = 60,
  testIssuer = "http://127.0.0.1:8080/realms/harness";

const sessionStore = (userRoot: string) => managedRbacSessionStore(userRoot, testIssuer, "harness");

interface TestTlsCertificate {
  readonly keyFile: string;
  readonly certificateFile: string;
  readonly key: Buffer;
  readonly certificate: string;
}

function createTestTlsCertificate(
  root: string,
  name: string,
  isCa: boolean,
  commonName = "127.0.0.1",
): TestTlsCertificate {
  const keyFile = path.join(root, `${name}.key`),
    certificateFile = path.join(root, `${name}.pem`);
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
      certificateFile,
      "-subj",
      `/CN=${commonName}`,
      "-days",
      "1",
      "-addext",
      `basicConstraints=critical,CA:${isCa ? "TRUE" : "FALSE"}`,
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  return {
    keyFile,
    certificateFile,
    key: readFileSync(keyFile),
    certificate: readFileSync(certificateFile, "utf8"),
  };
}

async function startTlsListener(
  t: TestContext,
  certificate: TestTlsCertificate,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const server = createHttpsServer({ key: certificate.key, cert: certificate.certificate });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const close = () =>
    new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    });
  t.after(close);
  return { port: address.port, close };
}

function configureListener(root: string, certificate: TestTlsCertificate, port: number): void {
  writeFileSync(
    path.join(root, "rbac", "config.json"),
    JSON.stringify({
      url: "http://127.0.0.1:8080",
      realm: "harness",
      listener: {
        hostname: "127.0.0.1",
        port,
        certificateFile: certificate.certificateFile,
        certificateKeyFile: certificate.keyFile,
      },
    }),
  );
}

/** A Keycloak token endpoint whose refresh tokens slide with use and lapse after `lifetimeSeconds` idle. */
function fixture(start: number, ports: Partial<OidcSessionPorts>, t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-session-")),
    requests: Request[] = [],
    clock = { now: start },
    keycloak = { lifetimeSeconds: sessionLifetimeSeconds, refreshes: 0, issued: 0, reachable: true, revoked: false },
    live = { refreshToken: "", lapsesAt: 0 },
    issue = () => {
      const serial = ++keycloak.issued,
        claims = {
          iss: testIssuer,
          exp: Math.ceil((clock.now + accessTokenSeconds * 1_000) / 1_000),
          realm_access: { roles: ["access-admin"] },
          serial,
        };
      live.refreshToken = `refresh-${serial}`;
      live.lapsesAt = clock.now + keycloak.lifetimeSeconds * 1_000;
      return Response.json({
        access_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`,
        refresh_token: live.refreshToken,
        expires_in: accessTokenSeconds,
        refresh_expires_in: keycloak.lifetimeSeconds,
      });
    };
  // Register cleanup with the test lifecycle so cancellation releases the directory too.
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "rbac"), { recursive: true });
  writeFileSync(
    path.join(root, "rbac", "config.json"),
    JSON.stringify({ url: "http://127.0.0.1:8080", realm: "harness" }),
  );
  let nonce = 0;
  return {
    root,
    requests,
    clock,
    keycloak,
    service: createIdentitySession(root, {
      now: () => clock.now,
      randomBytes: ((size: number) => Buffer.alloc(size, ++nonce)) as typeof import("node:crypto").randomBytes,
      fetch: (async (input, init) => {
        if (String(input).endsWith("/.well-known/openid-configuration")) return Response.json({ issuer: testIssuer });
        requests.push(new Request(input, init));
        if (!String(input).endsWith("/token"))
          return Response.json({ sub: "keycloak-subject", harness_person_id: "person-zeyu" });
        const form = init?.body as URLSearchParams;
        if (form.get("grant_type") !== "refresh_token") return issue();
        keycloak.refreshes += 1;
        if (!keycloak.reachable) throw new TypeError("fetch failed");
        if (keycloak.revoked || form.get("refresh_token") !== live.refreshToken || live.lapsesAt <= clock.now)
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        return issue();
      }) as typeof fetch,
      ...ports,
    }),
  };
}

async function signIn(active: ReturnType<typeof fixture>): Promise<Record<string, unknown>> {
  const begun = await active.service.begin("http://127.0.0.1:43123/callback");
  return active.service.complete("authorization-code", String(begun.state));
}

const serialOf = (accessToken: string | undefined): unknown =>
  JSON.parse(Buffer.from(accessToken!.split(".")[1]!, "base64url").toString("utf8")).serial;

test("PKCE login validates state, keeps tokens daemon-side, and binds the Keycloak person", async (t) => {
  const { service, requests, root } = fixture(1_000, {}, t),
    redirectUri = "http://127.0.0.1:43123/callback",
    begun = await service.begin(redirectUri),
    authorizationUrl = new URL(String(begun.authorizationUrl));
  assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorizationUrl.searchParams.get("redirect_uri"), redirectUri);
  const completed = await service.complete("authorization-code", String(begun.state));
  // The receipt's deadline is the session lifetime, not the access token's short life.
  assert.deepEqual(completed, {
    ok: true,
    authenticated: true,
    personId: "person-zeyu",
    expiresAt: 1_000 + sessionLifetimeSeconds * 1_000,
  });
  assert.match(await requests[0]!.text(), /code_verifier=/u);
  const bound = (await service.bind({ transportKind: "unix-socket" })).oidcPrincipal;
  assert.equal(bound?.provider.policyRef, "keycloak-policy@1");
  const { provider: _provider, ...publicBound } = bound!;
  assert.deepEqual(
    { ...publicBound, accessToken: "<redacted>" },
    {
      personId: "person-zeyu",
      subject: "keycloak-subject",
      expiresAt: 55_000,
      accessToken: "<redacted>",
      authority: { url: "http://127.0.0.1:8080", realm: "harness", clientId: "harness-center" },
    },
  );
  assert.equal((await service.requireSession()).personId, "person-zeyu");
  assert.equal("accessToken" in completed, false);
  assert.equal("refreshToken" in completed, false);
  // The refresh token stays in the daemon's own session file, readable by the daemon's user only.
  const sessionFile = sessionStore(root).read();
  assert.ok(sessionFile);
  assert.equal(JSON.parse(sessionFile).issuer, testIssuer);
  assert.equal(
    statSync(
      path.join(
        root,
        "rbac",
        "oidc-sessions",
        `${createHash("sha256")
          .update(JSON.stringify([testIssuer, "harness"]))
          .digest("hex")}.json`,
      ),
    ).mode & 0o777,
    0o600,
  );
});

test("missing external Keycloak URL or realm reports that a center is required", async (t) => {
  const { service, root } = fixture(1_000, {}, t),
    configFile = path.join(root, "rbac", "config.json");
  writeFileSync(configFile, JSON.stringify({ mode: "external" }));
  await assert.rejects(service.begin("http://127.0.0.1:43123/callback"), { code: "oidc_center_required" });
});

test("under a listener the browser signs in at its hostname while the daemon keeps to loopback", async (t) => {
  const { service, requests, root } = fixture(1_000, {}, t);
  writeFileSync(path.join(root, "rbac", "listener.pem"), "public listener certificate");
  writeFileSync(
    path.join(root, "rbac", "config.json"),
    JSON.stringify({
      url: "http://127.0.0.1:8080",
      realm: "harness",
      listener: {
        hostname: "center.example.test",
        port: 8443,
        certificateFile: path.join(root, "rbac", "listener.pem"),
        certificateKeyFile: path.join(root, "rbac", "listener-key.pem"),
        address: "127.0.0.1",
      },
    }),
  );
  assert.equal(service.discovery("node-one")?.certificate, "public listener certificate");
  const begun = await service.begin("http://127.0.0.1:43123/callback"),
    authorizationUrl = new URL(String(begun.authorizationUrl));
  assert.equal(authorizationUrl.origin, "https://center.example.test:8443");
  assert.equal(authorizationUrl.pathname, "/realms/harness/protocol/openid-connect/auth");
  assert.equal(authorizationUrl.searchParams.get("redirect_uri"), "http://127.0.0.1:43123/callback");
  await service.complete("authorization-code", String(begun.state));
  assert.deepEqual([...new Set(requests.map((request) => new URL(request.url).origin))], ["http://127.0.0.1:8080"]);
});

test("an invitation names the listener other machines can reach, not the center's loopback", async (t) => {
  const systemRoots: string[] = [],
    { service, root } = fixture(1_000, { defaultCaCertificates: () => systemRoots }, t),
    certificate = createTestTlsCertificate(root, "listener", true),
    listener = await startTlsListener(t, certificate);
  systemRoots.push(certificate.certificate);
  configureListener(root, certificate, listener.port);
  const invitation = await service.interactiveAuthority();
  assert.equal(invitation.url, `https://127.0.0.1:${listener.port}`);
  assert.equal(invitation.certificate, undefined, "a system-trusted listener needs no invitation CA");
});

test("a private listener invitation carries its configured self-signed CA root", async (t) => {
  const { service, root } = fixture(1_000, { defaultCaCertificates: () => [] }, t),
    certificate = createTestTlsCertificate(root, "listener", true),
    listener = await startTlsListener(t, certificate);
  configureListener(root, certificate, listener.port);
  const invitation = await service.interactiveAuthority();
  assert.equal(invitation.url, `https://127.0.0.1:${listener.port}`);
  assert.equal(invitation.certificate, certificate.certificate);

  const leaf = createTestTlsCertificate(root, "listener-leaf", false),
    leafListener = await startTlsListener(t, leaf);
  configureListener(root, leaf, leafListener.port);
  await assert.rejects(service.interactiveAuthority(), { code: "oidc_login_trust_unavailable" });
});

test("a private IP listener invitation carries its CA when the DNS common name differs", async (t) => {
  const { service, root } = fixture(1_000, { defaultCaCertificates: () => [] }, t),
    certificate = createTestTlsCertificate(root, "listener", true, "listener.example.test"),
    listener = await startTlsListener(t, certificate);
  configureListener(root, certificate, listener.port);
  const invitation = await service.interactiveAuthority();
  assert.equal(invitation.url, `https://127.0.0.1:${listener.port}`);
  assert.equal(invitation.certificate, certificate.certificate);
});

test("an unreachable login listener surfaces its connection error", async (t) => {
  const { service, root } = fixture(1_000, { defaultCaCertificates: () => [] }, t),
    certificate = createTestTlsCertificate(root, "listener", true),
    listener = await startTlsListener(t, certificate);
  await listener.close();
  configureListener(root, certificate, listener.port);
  await assert.rejects(service.interactiveAuthority(), { code: "ECONNREFUSED" });
});

test("a session in use outlives its access token without signing in again", async (t) => {
  const active = fixture(1_000, {}, t);
  await signIn(active);
  const first = (await active.service.bind({ transportKind: "unix-socket" })).oidcPrincipal;
  assert.equal(serialOf(first?.accessToken), 1);
  // Three access token lifetimes of continued use: every use past the token's life renews the token
  // while the reported deadline stays the session lifetime each renewal slides forward.
  for (const cycle of [1, 2, 3]) {
    active.clock.now += (accessTokenSeconds + 5) * 1_000;
    assert.deepEqual(await active.service.status(), {
      ok: true,
      authenticated: true,
      deviceLoginRequests: [],
      personId: "person-zeyu",
      expiresAt: active.clock.now + sessionLifetimeSeconds * 1_000,
    });
    const bound = (await active.service.bind({ transportKind: "unix-socket" })).oidcPrincipal;
    assert.equal(serialOf(bound?.accessToken), cycle + 1);
    assert.equal(bound!.expiresAt > active.clock.now, true);
    assert.equal((await active.service.requireSession()).personId, "person-zeyu");
  }
  assert.equal(active.keycloak.refreshes, 3);
});

test("starting a second login does not sign out the existing session when the browser is cancelled", async (t) => {
  const active = fixture(1_000, {}, t);
  await signIn(active);
  const boundBefore = (await active.service.bind({ transportKind: "unix-socket" })).oidcPrincipal;
  await active.service.begin("http://127.0.0.1:43124/callback");

  // The GUI cancellation aborts its browser/callback wait and leaves this pending attempt unused.
  // Starting that attempt must not invalidate a session that was already committed before it.
  assert.equal((await active.service.status()).personId, "person-zeyu");
  const boundAfter = (await active.service.bind({ transportKind: "unix-socket" })).oidcPrincipal;
  assert.equal(boundAfter?.personId, boundBefore?.personId);
  assert.equal((await active.service.status()).authenticated, true);
});

test("concurrent uses of a session whose access token lapsed renew it once", async (t) => {
  const active = fixture(1_000, {}, t);
  await signIn(active);
  active.clock.now += (accessTokenSeconds + 5) * 1_000;
  const [status, bound, session] = await Promise.all([
    active.service.status(),
    active.service.bind({ transportKind: "unix-socket" }),
    active.service.requireSession(),
  ]);
  assert.equal(status.authenticated, true);
  assert.equal(serialOf(bound.oidcPrincipal?.accessToken), 2);
  assert.equal(session.personId, "person-zeyu");
  assert.equal(active.keycloak.refreshes, 1);
});

test("a session idle past the session lifetime is signed out, and not retried", async (t) => {
  const active = fixture(1_000, {}, t);
  await signIn(active);
  // Just inside the lifetime the session still renews; the renewal slides the lifetime forward.
  active.clock.now += sessionLifetimeSeconds * 1_000 - 1;
  assert.equal((await active.service.status()).authenticated, true);
  active.clock.now += sessionLifetimeSeconds * 1_000;
  assert.deepEqual(await active.service.status(), { ok: true, authenticated: false });
  assert.equal(sessionStore(active.root).read(), undefined);
  assert.equal((await active.service.bind({ transportKind: "unix-socket" })).oidcPrincipal, undefined);
  await assert.rejects(active.service.requireSession(), { code: "authentication_required" });
  assert.equal(active.keycloak.refreshes, 2);
});

test("a session whose refresh token Keycloak revoked is signed out instead of let through", async (t) => {
  const active = fixture(1_000, {}, t);
  await signIn(active);
  active.keycloak.revoked = true;
  // The access token it already holds stays usable until it lapses; the renewal is what Keycloak refuses.
  active.clock.now += (accessTokenSeconds + 5) * 1_000;
  assert.equal((await active.service.bind({ transportKind: "unix-socket" })).oidcPrincipal, undefined);
  assert.deepEqual(await active.service.status(), { ok: true, authenticated: false });
  await assert.rejects(active.service.requireSession(), { code: "authentication_required" });
  assert.equal(active.keycloak.refreshes, 1);
});

test("an unreachable Keycloak fails the renewal without ending the session", async (t) => {
  const active = fixture(1_000, {}, t);
  await signIn(active);
  active.clock.now += (accessTokenSeconds + 5) * 1_000;
  active.keycloak.reachable = false;
  await assert.rejects(active.service.status(), { code: "oidc_session_unavailable" });
  await assert.rejects(active.service.requireSession(), { code: "oidc_session_unavailable" });
  // A request is bound without a principal, so it fails closed while lifecycle operations still run.
  assert.equal((await active.service.bind({ transportKind: "unix-socket" })).oidcPrincipal, undefined);
  active.keycloak.reachable = true;
  assert.equal((await active.service.status()).authenticated, true);
});

test("a lowered session lifetime applies to a signed-in session at its next renewal", async (t) => {
  const active = fixture(1_000, {}, t);
  await signIn(active);
  active.keycloak.lifetimeSeconds = 300;
  active.clock.now += (accessTokenSeconds + 5) * 1_000;
  assert.equal((await active.service.status()).expiresAt, active.clock.now + 300_000);
});

test("a connection that outlives the access token carries the session as it is on each request", async (t) => {
  const active = fixture(1_000, {}, t),
    server = createJsonRpcProtocolServer({
      host: {
        manageRbac: async (_request: unknown, auth: DaemonAuthenticationContext) => ({
          ok: true,
          serial: auth.oidcPrincipal ? serialOf(auth.oidcPrincipal.accessToken) : null,
        }),
      } as unknown as DaemonHost,
      build: daemonBuildStamp(),
      authContext: { transportKind: "unix-socket" },
      sessionPrincipal: async () => (await active.service.bind({ transportKind: "unix-socket" })).oidcPrincipal,
      emit: async () => undefined,
    }),
    serial = async () =>
      (
        (await server.handle({
          jsonrpc: "2.0",
          id: 2,
          method: "daemon.rbac.manage",
          params: { operation: "group-list" },
        })) as {
          result: { serial: unknown };
        }
      ).result.serial;
  await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
  });
  assert.equal(await serial(), null);
  await signIn(active);
  assert.equal(await serial(), 1);
  const bound = await active.service.bind({ transportKind: "unix-socket" });
  assert.equal(serialOf(bound.oidcPrincipal?.accessToken), 1);
  active.clock.now += (accessTokenSeconds + 5) * 1_000;
  assert.equal(await serial(), 2);
  assert.equal(serialOf(bound.oidcPrincipal?.accessToken), 1, "an already returned binding is a request snapshot");
  active.keycloak.revoked = true;
  active.clock.now += (accessTokenSeconds + 5) * 1_000;
  assert.equal(await serial(), null);
});

test("mismatched callback state is rejected and logout ends the session", async (t) => {
  const active = fixture(1_000, {}, t);
  await active.service.begin("http://localhost:1234/callback");
  await assert.rejects(active.service.complete("code", "wrong-state"), { code: "oidc_state_invalid" });

  const signedIn = fixture(100_000, {}, t);
  await signIn(signedIn);
  assert.equal((await signedIn.service.status()).authenticated, true);
  assert.deepEqual(await signedIn.service.logout(), { ok: true, authenticated: false });
  assert.equal((await signedIn.service.bind({ transportKind: "unix-socket" })).oidcPrincipal, undefined);
});

test("login rejects non-loopback callbacks", async (t) => {
  const { service } = fixture(1_000, {}, t);
  await assert.rejects(() => service.begin("https://example.com/callback"), { code: "oidc_redirect_invalid" });
});

test("repository actions fail closed without a live OIDC principal", () => {
  assert.throws(() => localDefaultBinding({ transportKind: "unix-socket" }), { code: "authentication_required" });
  assert.throws(
    () =>
      localDefaultBinding({
        transportKind: "unix-socket",
        oidcPrincipal: {
          personId: "person-expired",
          subject: "subject",
          expiresAt: Date.now() - 1,
          accessToken: "expired",
          authority: { url: "http://127.0.0.1:8080", realm: "harness", clientId: "harness-center" },
        },
      }),
    { code: "authentication_required" },
  );
});

test("first administrator closes after one success and fleet policy admin without realm roles can invite", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-admin-")),
    rbac = path.join(root, "rbac"),
    keycloak = fakeKeycloak();
  t.after(() => removeTempRepository(root));
  mkdirSync(rbac, { recursive: true });
  writeFileSync(path.join(rbac, "config.json"), JSON.stringify({ url: "http://127.0.0.1:8080", realm: "harness" }));
  writeFileSync(path.join(rbac, "center-client-secret"), "fixture-secret");
  const jwt = `x.${Buffer.from(JSON.stringify({ iss: testIssuer, exp: Math.ceil((Date.now() + 60_000) / 1_000), realm_access: { roles: [] } })).toString("base64url")}.x`,
    service = createIdentitySession(root, {
      fetch: (async (input, init) => {
        const url = String(input);
        if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ issuer: testIssuer });
        if (url.endsWith("/protocol/openid-connect/token")) {
          const body = String(init?.body ?? "");
          if (body.includes("uma-ticket")) return keycloak.fetch(input, init);
          return body.includes("authorization_code")
            ? Response.json({ access_token: jwt, refresh_token: "refresh", expires_in: 60, refresh_expires_in: 21_600 })
            : Response.json({ access_token: "center-token" });
        }
        if (url.endsWith("/protocol/openid-connect/userinfo"))
          return Response.json({ sub: "owner-subject", harness_person_id: "person-owner" });
        return keycloak.fetch(input, init);
      }) as typeof fetch,
    });
  const admin = {
    username: "owner",
    email: "owner@example.invalid",
    displayName: "Owner",
    password: "fixture-password",
    personId: "person-owner",
  };
  keycloak.node("edge-preexisting", "person-owner");
  assert.deepEqual(await service.bootstrapAdmin(admin), { ok: true, created: true, personId: "person-owner" });
  const clientsResponse = await keycloak.fetch(
    "http://127.0.0.1:8080/admin/realms/harness/clients?clientId=harness-node-edge-preexisting",
    { headers: { authorization: "Bearer center-token" } },
  );
  const [edgeClient] = (await clientsResponse.json()) as readonly { id: string }[];
  assert.ok(edgeClient, "expected harness-node-edge-preexisting in realm");
  const scopesResponse = await keycloak.fetch(
    `http://127.0.0.1:8080/admin/realms/harness/clients/${edgeClient.id}/default-client-scopes`,
    { headers: { authorization: "Bearer center-token" } },
  );
  const defaultScopes = ((await scopesResponse.json()) as readonly { name: string }[]).map((scope) => scope.name);
  assert.equal(defaultScopes.includes("consent"), true, "edge node client receives default consent scope at bootstrap");
  await assert.rejects(service.bootstrapAdmin(admin), { code: "bootstrap_admin_closed" });
  keycloak.interactiveSession("person-owner", "local", "http://127.0.0.1:8080", jwt);
  const login = await service.begin("http://127.0.0.1:1234/callback");
  await service.complete("code", String(login.state));
  const aliceInvite = await service.invite({
    username: "alice",
    email: "alice@example.invalid",
    displayName: "Alice",
    personId: "person-alice",
  });
  assert.equal(aliceInvite.ok, true);
  assert.equal(aliceInvite.invited, true);
  assert.equal(aliceInvite.personId, "person-alice");
  assert.equal(typeof aliceInvite.temporaryPassword, "string");
  assert.ok(String(aliceInvite.temporaryPassword).length >= 22, "temporaryPassword has >=128 bits entropy");
  const aliceUser = [...keycloak.users.values()].find((user) => user.username === "alice")!;
  assert.deepEqual(aliceUser.requiredActions, ["UPDATE_PASSWORD"]);
  assert.deepEqual(aliceUser.credentials, [
    { type: "password", value: String(aliceInvite.temporaryPassword), temporary: true },
  ]);
  assert.equal(keycloak.sentActionEmails.length, 0);
  // Negative control: calling execute-actions-email directly without SMTP fails with HTTP 500.
  const noSmtpEmail = await keycloak.fetch(
    `http://127.0.0.1:8080/admin/realms/harness/users/${aliceUser.id}/execute-actions-email`,
    { method: "PUT", body: JSON.stringify(["UPDATE_PASSWORD"]) },
  );
  assert.equal(noSmtpEmail.status, 500);

  // When SMTP host is configured, invite sends execute-actions-email and omits temporaryPassword.
  keycloak.configureSmtp("smtp.example.invalid");
  const bobInvite = await service.invite({
    username: "bob",
    email: "bob@example.invalid",
    displayName: "Bob",
    personId: "person-bob",
  });
  assert.deepEqual(bobInvite, { ok: true, invited: true, personId: "person-bob" });
  const bobUser = [...keycloak.users.values()].find((user) => user.username === "bob")!;
  assert.deepEqual(bobUser.requiredActions, ["VERIFY_EMAIL", "UPDATE_PASSWORD"]);
  assert.deepEqual(bobUser.credentials, []);
  assert.equal(keycloak.sentActionEmails.length, 1);
  assert.equal(keycloak.sentActionEmails[0]?.userId, bobUser.id);
});

test("SMTP email delivery failure rolls back the newly invited Keycloak user", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-smtp-rollback-")),
    rbac = path.join(root, "rbac"),
    keycloak = fakeKeycloak();
  t.after(() => removeTempRepository(root));
  mkdirSync(rbac, { recursive: true });
  writeFileSync(path.join(rbac, "config.json"), JSON.stringify({ url: "http://127.0.0.1:8080", realm: "harness" }));
  writeFileSync(path.join(rbac, "center-client-secret"), "fixture-secret");
  keycloak.accessAdmin("person-admin");
  keycloak.configureSmtp("smtp.example.invalid");
  const jwt = `x.${Buffer.from(JSON.stringify({ iss: testIssuer, realm_access: { roles: ["access-admin"] } })).toString("base64url")}.x`;
  keycloak.interactiveSession("person-admin", "local", "http://127.0.0.1:8080", jwt);
  sessionStore(root).write(
    JSON.stringify({
      schema: "harness-oidc-session/v3",
      issuer: testIssuer,
      accessToken: jwt,
      refreshToken: jwt,
      subject: "person-admin",
      personId: "person-admin",
      expiresAt: Date.now() + 3_600_000,
      sessionExpiresAt: Date.now() + 3_600_000,
      roles: ["access-admin"],
    }),
  );
  const service = createIdentitySession(root, {
    fetch: (async (input, init) => {
      const url = String(input);
      if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ issuer: testIssuer });
      if (url.endsWith("/protocol/openid-connect/token")) {
        const body = String(init?.body ?? "");
        if (body.includes("uma-ticket")) return keycloak.fetch(input, init);
        return Response.json({ access_token: "center-token" });
      }
      if (url.endsWith("/protocol/openid-connect/userinfo"))
        return Response.json({ sub: "person-admin", harness_person_id: "person-admin" });
      if (url.endsWith("/execute-actions-email")) return new Response("smtp rejected", { status: 500 });
      return keycloak.fetch(input, init);
    }) as typeof fetch,
  });
  await assert.rejects(
    service.invite({
      username: "charlie",
      email: "charlie@example.invalid",
      displayName: "Charlie",
      personId: "person-charlie",
    }),
    { code: "keycloak_admin_rejected" },
  );
  assert.equal(
    [...keycloak.users.values()].some((user) => user.username === "charlie"),
    false,
    "failed SMTP email delivery must roll back the newly created Keycloak user",
  );
});

test("an invitation inside the OIDC write queue renews a lapsing session in place", { timeout: 10_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-inwriter-")),
    rbac = path.join(root, "rbac");
  t.after(() => removeTempRepository(root));
  mkdirSync(rbac, { recursive: true });
  writeFileSync(path.join(rbac, "config.json"), JSON.stringify({ url: "http://127.0.0.1:8080", realm: "harness" }));
  writeFileSync(path.join(rbac, "center-client-secret"), "fixture-secret");
  let refreshes = 0;
  const keycloak = fakeKeycloak();
  keycloak.accessAdmin("person-admin");
  const adminJwt = `x.${Buffer.from(JSON.stringify({ iss: testIssuer, exp: Math.ceil((Date.now() + 3_600_000) / 1_000), realm_access: { roles: ["access-admin"] } })).toString("base64url")}.x`,
    service = createIdentitySession(root, {
      fetch: (async (input, init) => {
        const url = String(input),
          method = init?.method ?? "GET";
        if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ issuer: testIssuer });
        if (url.endsWith("/protocol/openid-connect/token")) {
          const form = init?.body as URLSearchParams;
          if (form.get("grant_type")?.includes("uma-ticket")) return keycloak.fetch(input, init);
          if (form.get("grant_type") === "refresh_token") {
            refreshes += 1;
            return Response.json({
              access_token: adminJwt,
              refresh_token: form.get("refresh_token"),
              expires_in: 3_600,
              refresh_expires_in: 21_600,
            });
          }
          return Response.json({ access_token: "center-token" });
        }
        if (url.endsWith("/users") && method === "POST")
          return new Response(null, { status: 201, headers: { location: `${url}/user-invited` } });
        if (url.endsWith("/execute-actions-email")) return new Response(null, { status: 204 });
        if (url.endsWith("/userinfo"))
          return Response.json({ sub: "admin-subject", harness_person_id: "person-admin" });
        return keycloak.fetch(input, init);
      }) as typeof fetch,
    });
  keycloak.interactiveSession("person-admin", "local", "http://127.0.0.1:8080", adminJwt);
  // The stored session sits inside the 30s renewal margin, so its next use must renew before authorizing.
  sessionStore(root).write(
    JSON.stringify({
      schema: "harness-oidc-session/v3",
      issuer: testIssuer,
      accessToken: "stale-admin-token",
      refreshToken: "stale-admin-token",
      subject: "admin-subject",
      personId: "person-admin",
      expiresAt: Date.now() + 10_000,
      sessionExpiresAt: Date.now() + 3_600_000,
      roles: ["access-admin"],
    }),
  );
  const invitation = await service.serialize(() =>
    service.invite(
      { username: "alice", email: "alice@example.invalid", displayName: "Alice", personId: "person-alice" },
      true,
    ),
  );
  assert.equal(invitation.ok, true);
  assert.equal(invitation.invited, true);
  assert.equal(invitation.personId, "person-alice");
  assert.equal(typeof invitation.temporaryPassword, "string");
  assert.equal(refreshes, 1, "the lapsing session renewed once in place, never queued behind the caller");
});

const remoteAuthority: OidcLoginAuthority = {
  url: "https://center.example.test",
  realm: "harness",
  clientId: "harness-node-fixture",
};

for (const late of ["success", "failure"] as const) {
  test(`late authority ${late} cannot replace a newer PKCE attempt`, async (t) => {
    const authority = Promise.withResolvers<OidcLoginAuthority>();
    let calls = 0;
    const active = fixture(
      1_000,
      {
        loginAuthority: async () => (++calls === 1 ? authority.promise : remoteAuthority),
      },
      t,
    );
    const first = active.service.begin("http://127.0.0.1:1111/callback", "old-target");
    const rejected = assert.rejects(
      first,
      late === "success" ? { code: "oidc_login_superseded" } : /authority unavailable/u,
    );
    const fresh = await active.service.begin("http://127.0.0.1:2222/callback", "new-target");
    if (late === "success") authority.resolve(remoteAuthority);
    else authority.reject(new Error("authority unavailable"));
    await rejected;
    assert.equal((await active.service.complete("fresh-code", String(fresh.state))).authenticated, true);
    const form = new URLSearchParams(await active.requests[0]!.text());
    assert.equal(form.get("redirect_uri"), "http://127.0.0.1:2222/callback");
    assert.equal(form.get("code"), "fresh-code");
    assert.equal(JSON.parse(sessionStore(active.root).read()!).loginTarget, "new-target");
  });
}

test("an old or unknown callback does not consume the current attempt", async (t) => {
  const { service, requests } = fixture(1_000, {}, t);
  const old = await service.begin("http://localhost:1111/callback");
  const fresh = await service.begin("http://localhost:2222/callback");
  for (const state of [String(old.state), "unknown-state"]) {
    await assert.rejects(service.complete("old-code", state), { code: "oidc_state_invalid" });
  }
  assert.equal(requests.length, 0);
  assert.equal((await service.complete("fresh-code", String(fresh.state))).authenticated, true);
  await assert.rejects(service.complete("replay", String(fresh.state)), { code: "oidc_state_invalid" });
});

for (const stage of ["token", "userinfo"] as const) {
  test(`an old complete delayed at ${stage} cannot overwrite a newer identity`, async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const active = fixture(
      1_000,
      {
        fetch: (async (input, init) => {
          if (String(input).endsWith("/.well-known/openid-configuration")) return Response.json({ issuer: testIssuer });
          const token = String(input).endsWith("/token");
          const code = token
            ? (init!.body as URLSearchParams).get("code")
            : JSON.parse(
                Buffer.from(new Headers(init?.headers).get("authorization")!.split(".")[1]!, "base64url").toString(),
              ).person;
          if (code === "old" && (stage === "token") === token) {
            entered.resolve();
            await release.promise;
          }
          return Response.json(
            token
              ? {
                  access_token: `x.${Buffer.from(JSON.stringify({ iss: testIssuer, person: code, exp: 301 })).toString("base64url")}.x`,
                  refresh_token: "fixture-refresh",
                  expires_in: 300,
                  refresh_expires_in: 1800,
                }
              : { sub: code, harness_person_id: code },
          );
        }) as typeof fetch,
      },
      t,
    );
    const first = await active.service.begin("http://localhost:1111/callback");
    const completed = active.service.complete("old", String(first.state));
    const rejected = assert.rejects(completed, { code: "oidc_login_superseded" });
    await entered.promise;
    const fresh = await active.service.begin("http://localhost:2222/callback");
    assert.equal((await active.service.complete("fresh", String(fresh.state))).personId, "fresh");
    release.resolve();
    await rejected;
    assert.equal((await active.service.status()).personId, "fresh");
  });
}

test("logout invalidates authority discovery before it can publish a pending login", async (t) => {
  const authority = Promise.withResolvers<OidcLoginAuthority>();
  const { service } = fixture(1_000, { loginAuthority: () => authority.promise }, t);
  const begun = service.begin("http://localhost:1111/callback", "remote-target");
  const rejected = assert.rejects(begun, { code: "oidc_login_superseded" });
  await service.logout();
  authority.resolve(remoteAuthority);
  await rejected;
  assert.equal((await service.status()).authenticated, false);
});

test("independent daemons reject each other's state without consuming their own login", async (t) => {
  const first = fixture(
    1_000,
    {
      randomBytes: ((size: number) => Buffer.alloc(size, 10)) as OidcSessionPorts["randomBytes"],
    },
    t,
  );
  const second = fixture(
    1_000,
    {
      randomBytes: ((size: number) => Buffer.alloc(size, 20)) as OidcSessionPorts["randomBytes"],
    },
    t,
  );
  const a = await first.service.begin("http://localhost:1111/callback");
  const b = await second.service.begin("http://localhost:2222/callback");
  await assert.rejects(first.service.complete("wrong-node", String(b.state)), { code: "oidc_state_invalid" });
  await assert.rejects(second.service.complete("wrong-node", String(a.state)), { code: "oidc_state_invalid" });
  assert.equal(first.requests.length + second.requests.length, 0);
  assert.equal((await first.service.complete("a", String(a.state))).authenticated, true);
  assert.equal((await second.service.complete("b", String(b.state))).authenticated, true);
});

test("offline identity is confined to replica reads and expires independently of the token", async (t) => {
  const active = fixture(Date.now(), {}, t);
  await signIn(active);
  active.clock.now += 65_000;
  active.keycloak.reachable = false;
  const auth = { transportKind: "unix-socket" as const };
  const bound = await active.service.bind(auth, undefined, true);
  assert.equal(bound.oidcPrincipal, undefined);
  assert.equal(bound.replicaReadPrincipal?.personId, "person-zeyu");
  assert.equal(localDefaultBinding(bound, null, true).actor.principal.personId, "person-zeyu");
  const sessionEnvironment = { TEST_OFFLINE_SESSION: "retained" };
  const replicaBinding = localDefaultBinding({ ...bound, sessionEnvironment }, null, true);
  assert.deepEqual(replicaBinding.sessionEnvironment, sessionEnvironment);
  assert.equal(replicaBinding.keycloakAuthorization, undefined);
  const withOnlinePrincipal = {
    ...bound,
    oidcPrincipal: {
      personId: "online-person",
      subject: "online-subject",
      accessToken: "online-token",
      expiresAt: Date.now() + 60_000,
      authority: { url: "https://keycloak.example", realm: "harness", clientId: "harness-center" },
    },
  };
  const preferredReplica = localDefaultBinding(withOnlinePrincipal, null, true);
  assert.equal(preferredReplica.actor.principal.personId, "person-zeyu");
  assert.equal(preferredReplica.keycloakAuthorization, undefined);
  assert.equal(localDefaultBinding(withOnlinePrincipal).actor.principal.personId, "online-person");
  const expiredReplica = {
    ...withOnlinePrincipal,
    replicaReadPrincipal: { personId: "expired-person", sessionExpiresAt: Date.now() - 1 },
  };
  assert.equal(localDefaultBinding(expiredReplica, null, true).actor.principal.personId, "online-person");
  assert.throws(() => localDefaultBinding({ ...expiredReplica, oidcPrincipal: undefined }, null, true), {
    code: "authentication_required",
  });
  assert.throws(() => localDefaultBinding(bound), { code: "authentication_required" });
  assert.equal((await active.service.bind(auth)).replicaReadPrincipal, undefined);
  const store = sessionStore(active.root);
  const saved = JSON.parse(store.read()!);
  active.clock.now = saved.sessionExpiresAt;
  assert.equal((await active.service.bind(auth, undefined, true)).replicaReadPrincipal, undefined);
  assert.equal(JSON.parse(store.read()!).expiresAt, saved.expiresAt);
});

for (const end of ["expiry", "logout"] as const)
  for (const response of ["unreachable", "success"] as const) {
    test(`a session ending by ${end} while renewal waits for ${response} cannot bind a replica read`, async (t) => {
      let started!: () => void, finish!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const active = fixture(
        Date.now(),
        {
          fetch: (async (input, init) => {
            if (String(input).endsWith("/.well-known/openid-configuration"))
              return Response.json({ issuer: testIssuer });
            const grant = (init?.body as URLSearchParams | undefined)?.get("grant_type");
            if (grant === "refresh_token") {
              started();
              await waiting;
              if (response === "unreachable") throw new TypeError("unreachable");
              return Response.json({
                access_token: `x.${Buffer.from(JSON.stringify({ iss: testIssuer, exp: Math.ceil((active.clock.now + 60_000) / 1_000) })).toString("base64url")}.x`,
                refresh_token: "new",
                expires_in: 60,
                refresh_expires_in: 120,
              });
            }
            if (String(input).endsWith("/token"))
              return Response.json({
                access_token: `x.${Buffer.from(JSON.stringify({ iss: testIssuer, exp: Math.ceil((active.clock.now + 60_000) / 1_000) })).toString("base64url")}.x`,
                refresh_token: "refresh",
                expires_in: 60,
                refresh_expires_in: 120,
              });
            return Response.json({ sub: "subject", harness_person_id: "person-zeyu" });
          }) as typeof fetch,
        },
        t,
      );
      await signIn(active);
      active.clock.now += 65_000;
      const bound = active.service.bind({ transportKind: "unix-socket" }, undefined, true);
      await entered;
      const logout = end === "logout" ? active.service.logout() : undefined;
      if (end === "expiry") active.clock.now += 120_000;
      finish();
      const result = await bound;
      assert.equal(result.oidcPrincipal, undefined);
      assert.equal(result.replicaReadPrincipal, undefined);
      if (logout) {
        await logout;
        assert.equal(sessionStore(active.root).read(), undefined);
      }
    });
  }

test("HTTP 400 clears the session for offline reads and subsequent online uses", async (t) => {
  const active = fixture(Date.now(), {}, t);
  await signIn(active);
  active.clock.now += 65_000;
  active.keycloak.revoked = true;
  const bound = await active.service.bind({ transportKind: "unix-socket" }, undefined, true);
  assert.equal(bound.replicaReadPrincipal, undefined);
  assert.equal(bound.oidcPrincipal, undefined);
  assert.equal(sessionStore(active.root).read(), undefined);
  assert.equal((await active.service.status()).authenticated, false);
  assert.equal(active.keycloak.refreshes, 1);
});

test("a reachable token endpoint error does not grant an offline identity", async (t) => {
  const active = fixture(Date.now(), {}, t);
  await signIn(active);
  const store = sessionStore(active.root);
  store.write(JSON.stringify({ ...JSON.parse(store.read()!), expiresAt: Date.now() - 1 }));
  const service = createIdentitySession(active.root, {
    fetch: (async (input) =>
      String(input).endsWith("/.well-known/openid-configuration")
        ? Response.json({ issuer: testIssuer })
        : new Response(null, { status: 503 })) as typeof fetch,
  });
  assert.equal((await service.bind({ transportKind: "unix-socket" }, undefined, true)).replicaReadPrincipal, undefined);
});

test("replica reads reject an ended session even when its access token has time remaining", async (t) => {
  const active = fixture(Date.now(), {}, t);
  await signIn(active);
  const store = sessionStore(active.root);
  store.write(JSON.stringify({ ...JSON.parse(store.read()!), sessionExpiresAt: active.clock.now - 1 }));
  const bound = await active.service.bind({ transportKind: "unix-socket" }, undefined, true);
  assert.equal(bound.oidcPrincipal, undefined);
  assert.equal(bound.replicaReadPrincipal, undefined);
  assert.equal(active.keycloak.refreshes, 0);
});

test("authorization after delayed preparation renews the originally bound local session before UMA", async (t) => {
  const startedAt = Date.now(),
    active = fixture(startedAt, {}, t);
  await signIn(active);
  const auth = await active.service.bind({ transportKind: "unix-socket" }),
    binding = localDefaultBinding(auth),
    seen: unknown[] = [],
    evaluate = () =>
      evaluateKeycloakPerson({
        credential: binding.keycloakAuthorization!,
        personId: binding.actor.principal.personId,
        action: "task-complete",
        resource: { kind: "repository", repoId: "repo-delayed" },
        fetchPort: (async (_url, init) => {
          const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length),
            serial = serialOf(token);
          seen.push(serial);
          return serial === active.keycloak.issued && active.clock.now < startedAt + active.keycloak.issued * 60_000
            ? Response.json({ result: true })
            : Response.json({ error: "invalid_token" }, { status: 401 });
        }) as typeof fetch,
      });
  assert.equal((await evaluate()).outcome, "allowed", "negative control: no preparation delay");
  active.clock.now += 65_000;
  assert.equal((await evaluate()).outcome, "allowed", "the write cut must use a live token");
  assert.deepEqual(seen, [1, 2]);
  assert.equal(active.keycloak.refreshes, 1, "one normal session renewal, no UMA retry");
});

for (const endedBy of ["revoked", "expired", "logout", "new-login", "unreachable"] as const) {
  test(`delayed authorization refuses a session ended by ${endedBy} before sending UMA`, async (t) => {
    const active = fixture(Date.now(), {}, t);
    await signIn(active);
    const binding = localDefaultBinding(await active.service.bind({ transportKind: "unix-socket" }));
    active.clock.now += 65_000;
    if (endedBy === "revoked") active.keycloak.revoked = true;
    if (endedBy === "expired") active.clock.now += sessionLifetimeSeconds * 1_000;
    if (endedBy === "logout") await active.service.logout();
    if (endedBy === "new-login") await signIn(active);
    if (endedBy === "unreachable") active.keycloak.reachable = false;
    let evaluations = 0;
    await assert.rejects(
      evaluateKeycloakPerson({
        credential: binding.keycloakAuthorization!,
        personId: binding.actor.principal.personId,
        action: "task-complete",
        resource: { kind: "repository", repoId: "repo-delayed" },
        fetchPort: (async () => {
          evaluations += 1;
          return Response.json({ result: true });
        }) as typeof fetch,
      }),
      { code: endedBy === "unreachable" ? "oidc_session_unavailable" : "authentication_required" },
    );
    assert.equal(evaluations, 0);
  });
}

for (const transportCode of [undefined, "ECONNREFUSED"] as const) {
  test(`center token transport failure stays daemon_error (${transportCode ?? "fetch failed"})`, async (t) => {
    const cause = new TypeError("fetch failed", {
      cause: transportCode ? Object.assign(new Error("connection refused"), { code: transportCode }) : undefined,
    });
    const active = fixture(
      Date.now(),
      {
        fetch: async () => {
          throw cause;
        },
      },
      t,
    );
    writeFileSync(path.join(active.root, "rbac", "center-client-secret"), "fixture-secret");
    await assert.rejects(active.service.center(), (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error);
      assert.equal(error.code, "daemon_error");
      assert.equal(error.cause, cause);
      return true;
    });
  });
}

test("center token HTTP rejection retains its service authentication code", async (t) => {
  const active = fixture(Date.now(), { fetch: async () => new Response(null, { status: 401 }) }, t);
  writeFileSync(path.join(active.root, "rbac", "center-client-secret"), "fixture-secret");
  await assert.rejects(active.service.center(), { code: "rbac_admin_unavailable" });
});

test("center token is reused until its renewal margin, then acquired again", async (t) => {
  let calls = 0;
  const active = fixture(
    1_000,
    {
      fetch: async () => {
        calls += 1;
        return Response.json({ access_token: "center-1", expires_in: 10 });
      },
    },
    t,
  );
  writeFileSync(path.join(active.root, "rbac", "center-client-secret"), "fixture-secret");
  assert.equal((await active.service.center()).accessToken, "center-1");
  active.clock.now += 8_000;
  assert.equal((await active.service.center()).accessToken, "center-1");
  assert.equal(calls, 1);
  active.clock.now += 1_001;
  assert.equal((await active.service.center()).accessToken, "center-1");
  assert.equal(calls, 2);
});

// dec_B0B79908FE04BBA7766035765B/CH3: a cached token can expire in transit.
for (const rejectedStatus of [401, 403, 503]) {
  test(`center authorization refreshes once only for HTTP ${rejectedStatus}`, async (t) => {
    let tokenCalls = 0;
    const policyTokens: string[] = [],
      fetchPort: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/token"))
          return Response.json({ access_token: `center-${++tokenCalls}`, expires_in: 300 });
        if (url.pathname.endsWith("/userinfo")) return Response.json({ sub: "person-1" });
        if (url.pathname.endsWith("/users")) return Response.json([{ id: "user-1" }]);
        if (url.pathname.endsWith("/clients")) return Response.json([{ id: "client-1" }]);
        if (url.pathname.endsWith("/resource")) return Response.json([{ _id: "resource-1", name: "repo-1" }]);
        assert.ok(url.pathname.endsWith("/policy/evaluate"));
        const token = new Headers(init?.headers).get("authorization")!;
        policyTokens.push(token);
        return token === "Bearer center-1"
          ? new Response(null, { status: rejectedStatus })
          : Response.json({ status: "PERMIT", results: [{ status: "PERMIT" }] });
      },
      active = fixture(1_000, { fetch: fetchPort }, t);
    writeFileSync(path.join(active.root, "rbac", "center-client-secret"), "fixture-secret");
    const evaluate = () =>
      evaluateKeycloakPerson({
        credential: {
          session: {
            personId: "person-1",
            accessToken: "user-token",
            url: "http://127.0.0.1:8080",
            realm: "harness",
            clientId: "harness-center",
          },
          center: async (rejectedAccessToken?: string) => ({
            ...(await active.service.center(rejectedAccessToken)),
            clientId: "harness-center",
          }),
        },
        personId: "person-1",
        action: "task-create",
        resource: { kind: "repository", repoId: "repo-1" },
        fetchPort,
      });
    if (rejectedStatus === 401) {
      assert.equal((await evaluate()).outcome, "allowed");
      assert.deepEqual(policyTokens, ["Bearer center-1", "Bearer center-2"]);
      assert.equal((await evaluate()).outcome, "allowed");
      assert.deepEqual(policyTokens, ["Bearer center-1", "Bearer center-2", "Bearer center-2"]);
      assert.equal(tokenCalls, 2, "the replacement token remains cached");
    } else {
      // 403 is a policy rejection; a 503 is an availability answer and therefore
      // `keycloak_unavailable` (F-1). Neither refreshes the center token.
      await assert.rejects(evaluate(), {
        code: rejectedStatus === 503 ? "keycloak_unavailable" : "keycloak_admin_rejected",
      });
      assert.deepEqual(policyTokens, ["Bearer center-1"]);
      assert.equal(tokenCalls, 1);
    }
  });
}

test("a second center 401 surfaces without a third policy request or token acquisition", async (t) => {
  let tokenCalls = 0,
    policyCalls = 0;
  const fetchPort: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/token"))
        return Response.json({ access_token: `center-${++tokenCalls}`, expires_in: 300 });
      if (url.pathname.endsWith("/userinfo")) return Response.json({ sub: "person-1" });
      if (url.pathname.endsWith("/users")) return Response.json([{ id: "user-1" }]);
      if (url.pathname.endsWith("/clients")) return Response.json([{ id: "client-1" }]);
      if (url.pathname.endsWith("/resource")) return Response.json([{ _id: "resource-1", name: "repo-1" }]);
      policyCalls += 1;
      return new Response(null, { status: 401 });
    },
    active = fixture(1_000, { fetch: fetchPort }, t);
  writeFileSync(path.join(active.root, "rbac", "center-client-secret"), "fixture-secret");
  await assert.rejects(
    evaluateKeycloakPerson({
      credential: {
        session: {
          personId: "person-1",
          accessToken: "user-token",
          url: "http://127.0.0.1:8080",
          realm: "harness",
          clientId: "harness-center",
        },
        center: async (rejectedAccessToken?: string) => ({
          ...(await active.service.center(rejectedAccessToken)),
          clientId: "harness-center",
        }),
      },
      personId: "person-1",
      action: "task-create",
      resource: { kind: "repository", repoId: "repo-1" },
      fetchPort,
    }),
    { code: "keycloak_admin_rejected", status: 401 },
  );
  assert.equal(tokenCalls, 2);
  assert.equal(policyCalls, 2);
  assert.equal((await active.service.center()).accessToken, "center-2");
});

test("a listener change retires the cached center token from the previous issuer", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-listener-token-")),
    rbac = path.join(root, "rbac"),
    configFile = path.join(rbac, "config.json"),
    rejected = new Set<string>(),
    adminTokens: string[] = [];
  t.after(() => removeTempRepository(root));
  mkdirSync(rbac, { recursive: true });
  writeFileSync(configFile, JSON.stringify({ url: "http://127.0.0.1:8080", realm: "harness" }));
  writeFileSync(path.join(rbac, "center-client-secret"), "fixture-secret");
  let tokenCalls = 0;
  const service = createIdentitySession(root, {
    now: () => 1_000,
    fetch: (async (input, init) => {
      const url = String(input);
      if (url.endsWith("/protocol/openid-connect/token")) {
        tokenCalls += 1;
        return Response.json({ access_token: `center-${tokenCalls}`, expires_in: 300 });
      }
      if (new URL(url).pathname === "/admin/realms/harness/users") {
        const authorization = new Headers(init?.headers).get("authorization") ?? "";
        adminTokens.push(authorization);
        // Keycloak rejects tokens minted under the issuer it no longer serves.
        if ([...rejected].some((token) => authorization === `Bearer ${token}`))
          return new Response(null, { status: 401 });
        return Response.json([]);
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });
  assert.deepEqual(await service.bootstrapStatus(), { ok: true, required: true });
  // listener-set persists the new issuer and restarts Keycloak; the old center token stays cached in memory.
  rejected.add("center-1");
  writeFileSync(
    configFile,
    JSON.stringify({
      url: "http://127.0.0.1:8080",
      realm: "harness",
      listener: { hostname: "center.example.test", port: 8443 },
    }),
  );
  assert.deepEqual(await service.bootstrapStatus(), { ok: true, required: true });
  assert.deepEqual(adminTokens, ["Bearer center-1", "Bearer center-2"]);
  assert.equal(tokenCalls, 2);
});

test("the first administrator deletes the bootstrap user before retiring its password file", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-bootstrap-delete-")),
    rbac = path.join(root, "rbac"),
    calls: string[] = [],
    passwordFile = path.join(rbac, "bootstrap-admin-password");
  t.after(() => removeTempRepository(root));
  mkdirSync(rbac, { recursive: true });
  writeFileSync(path.join(rbac, "config.json"), JSON.stringify({ url: "http://127.0.0.1:8080", realm: "harness" }));
  writeFileSync(path.join(rbac, "center-client-secret"), "fixture-secret");
  writeFileSync(passwordFile, "bootstrap-secret", { mode: 0o600 });
  const keycloak = fakeKeycloak();
  const store = sessionStore(root),
    retire = store.retireBootstrap,
    service = createIdentitySession(root, {
      fetch: (async (input, init) => {
        const url = String(input),
          method = init?.method ?? "GET";
        if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ issuer: testIssuer });
        if (url.endsWith("/protocol/openid-connect/token")) return Response.json({ access_token: "center-token" });
        if (url.includes("username=harness-bootstrap")) return Response.json([{ id: "bootstrap-user" }]);
        if (url.endsWith("/users/bootstrap-user") && method === "DELETE") {
          calls.push("delete");
          return new Response(null, { status: 204 });
        }
        return keycloak.fetch(input, init);
      }) as typeof fetch,
      sessionStore: () => ({
        ...store,
        retireBootstrap: () => {
          calls.push("retire");
          retire();
        },
      }),
    });
  assert.deepEqual(
    await service.bootstrapAdmin({
      username: "owner",
      email: "owner@example.invalid",
      displayName: "Owner",
      password: "fixture-password",
      personId: "person-owner",
    }),
    { ok: true, created: true, personId: "person-owner" },
  );
  // The remote account goes first; its local one-time password only disappears once that succeeded.
  assert.deepEqual(calls, ["delete", "retire"]);
  assert.equal(existsSync(passwordFile), false);
});

test("center token expiry starts before acquisition and leaves a clock margin", async (t) => {
  let calls = 0;
  const active = fixture(
    1_000,
    {
      fetch: async () => {
        calls += 1;
        active.clock.now += 500;
        return Response.json({ access_token: `center-${calls}`, expires_in: 10 });
      },
    },
    t,
  );
  writeFileSync(path.join(active.root, "rbac", "center-client-secret"), "fixture-secret");
  assert.equal((await active.service.center()).accessToken, "center-1");
  active.clock.now = 9_999;
  assert.equal((await active.service.center()).accessToken, "center-1");
  active.clock.now = 10_000;
  assert.equal((await active.service.center()).accessToken, "center-2");
  assert.equal(calls, 2);
  assert.equal(
    (await active.service.center("center-1")).accessToken,
    "center-2",
    "a late rejection must not discard its replacement",
  );
  assert.equal(calls, 2);
});

test("center token HTTP timeout bounds hung Keycloak endpoints and surfaces keycloak_unavailable at authorization", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let aborted = 0;
  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          aborted += 1;
          reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
        },
        { once: true },
      );
    });
  const active = fixture(1_000, { fetch: hangingFetch }, t);
  writeFileSync(path.join(active.root, "rbac", "center-client-secret"), "fixture-secret");

  const centerCall = active.service.center();
  t.mock.timers.tick(9_999);
  assert.equal(aborted, 0, "center token must not abort before the 10s authority timeout");
  t.mock.timers.tick(1);
  assert.equal(aborted, 1, "center token must abort hung Keycloak requests at 10s");

  await assert.rejects(centerCall, { code: "daemon_error" });

  const authCall = evaluateKeycloakPerson({
    credential: {
      session: {
        personId: "person-1",
        accessToken: "user-token",
        url: "http://127.0.0.1:8080",
        realm: "harness",
        clientId: "harness-center",
      },
      center: () => active.service.center(),
    },
    personId: "person-1",
    action: "task-create",
    resource: { kind: "repository", repoId: "repo-1" },
    fetchPort: hangingFetch,
  });
  // Advance past the 10s timeout for the #centerToken() call inside evaluateKeycloakPerson.
  await Promise.resolve();
  t.mock.timers.tick(10_000);
  await assert.rejects(authCall, { code: "keycloak_unavailable" });
});
