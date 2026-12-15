// harness-test-tier: fast
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { OidcSessionService } from "../../src/keycloak/oidc-session-service.ts";
import { managedRbacSessionStore } from "../../src/keycloak/managed-rbac-service.ts";
import { withSessionFileLock } from "../../src/keycloak/oidc-session-store-lock.ts";
import type { OidcLoginAuthority, OidcSessionPorts, OidcSessionStorePort } from "@harness-anything/kernel";
import type { KeycloakEdgeLogin, KeycloakSessionHost } from "../../src/keycloak/session-host.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

interface RefreshRequest {
  readonly clientId: string | null;
  readonly clientSecret: string | null;
}

test("center discovery publishes the TLS name and browser login route", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-discovery-"));
  mkdirSync(path.join(root, "rbac"), { recursive: true });
  writeFileSync(
    path.join(root, "rbac", "config.json"),
    JSON.stringify({
      mode: "managed",
      url: "https://keycloak-internal.example.test",
      realm: "harness",
      clientId: "harness-center",
      servername: "keycloak-private.example.test",
      listener: {
        address: "0.0.0.0",
        hostname: "login.example.test",
        port: 9443,
        certificateFile: path.join(root, "login.crt"),
        certificateKeyFile: path.join(root, "login.key"),
      },
    }),
  );
  t.after(() => removeTempRepository(root));

  const authority = new OidcSessionService(root, {} as KeycloakSessionHost).discovery("node-a");
  assert.deepEqual(authority, {
    url: "https://login.example.test:9443",
    realm: "harness",
    clientId: "harness-node-node-a",
    servername: "login.example.test",
    browserUrl: "https://login.example.test:9443",
  });
});

function renewalFixture(
  t: TestContext,
  sessionAuthority: { readonly clientId?: string; readonly clientSecret?: string },
  expectedRequest: RefreshRequest,
  expiresAt = 1_000,
) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-renewal-authority-")),
    issuer = "https://identity.example.test/realms/harness",
    authority = { url: "https://identity.example.test", realm: "harness", clientId: "harness-gui" },
    edge = {
      schema: "fleet-edge-config/v1",
      repoId: "repo-a",
      host: "edge.example.test",
      port: 443,
      caPath: path.join(root, "edge-ca.pem"),
      nodeId: "node-a",
      credential: "edge-credential",
      viewRoot: root,
      quotaBytes: 1_024,
    },
    requests: RefreshRequest[] = [];
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "fleet-edge.json"), JSON.stringify(edge));
  t.after(() => removeTempRepository(root));

  let now = 1_000,
    resolveRefreshWrite!: () => void;
  const refreshWritten = new Promise<void>((resolve) => {
    resolveRefreshWrite = resolve;
  });
  let stored: string | undefined = JSON.stringify({
    schema: "harness-oidc-session/v3",
    issuer,
    accessToken: "expired-access-token",
    refreshToken: "refresh-original",
    subject: "subject-a",
    personId: "person-a",
    expiresAt,
    sessionExpiresAt: null,
    roles: [],
    loginTarget: root,
    authority: { url: authority.url, realm: authority.realm, ...sessionAuthority },
  });
  const store = {
    read: () => stored,
    write: (value: string) => {
      stored = value;
      if ((JSON.parse(value) as { readonly refreshToken?: string }).refreshToken === "refresh-next")
        resolveRefreshWrite();
    },
    delete: () => {
      stored = undefined;
    },
    retireBootstrap: () => {},
  };
  const selections = new Map<string, { readonly authority: OidcLoginAuthority; readonly issuer: string }>([
    [root, { authority, issuer }],
  ]);
  const host: KeycloakSessionHost = {
    centers: {
      read: (target) => selections.get(target ?? ""),
      write: (target, selection) => selections.set(target ?? "", selection),
    },
    readFleetEdgeConfig: (target) => {
      const file = path.join(target, "fleet-edge.json");
      return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as KeycloakEdgeLogin) : null;
    },
    readFleetLoginAuthorityClient: async () => authority,
    reportFleetDeviceLogin: async () => {},
    errorMessageWithCause: (error) => String(error),
    rootCaFromCertificateChain: () => undefined,
    systemCaCertificates: () => [],
    probeSystemCaTrust: async () => true,
    fetchWithTlsCa: (fetcher, _ca, input, init) => fetcher(input, init),
  };
  const ports: Partial<OidcSessionPorts> = {
    now: () => now,
    sessionStore: () => store,
    fetch: async (_input, init) => {
      const form = init?.body as URLSearchParams,
        request = { clientId: form.get("client_id"), clientSecret: form.get("client_secret") };
      requests.push(request);
      if (request.clientId !== expectedRequest.clientId || request.clientSecret !== expectedRequest.clientSecret)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({
        access_token: `x.${Buffer.from(JSON.stringify({ iss: issuer, exp: 1_200 })).toString("base64url")}.x`,
        refresh_token: "refresh-next",
        expires_in: 3_600,
        refresh_expires_in: 0,
        scope: "openid profile email offline_access",
      });
    },
  };
  return {
    root,
    requests,
    store,
    refreshWritten,
    setNow: (value: number) => {
      now = value;
    },
    service: new OidcSessionService(root, host, ports),
  };
}

test("renewal preserves an explicit login client after Fleet edge configuration appears", async (t) => {
  const cases = [
    {
      name: "harness-gui and its original client secret",
      authority: { clientId: "harness-gui", clientSecret: "gui-client-secret" },
      expected: { clientId: "harness-gui", clientSecret: "gui-client-secret" },
    },
    {
      name: "legacy authority without a client id",
      authority: {},
      expected: { clientId: "harness-node-node-a", clientSecret: "edge-credential" },
    },
    {
      name: "existing node authority",
      authority: { clientId: "harness-node-old" },
      expected: { clientId: "harness-node-node-a", clientSecret: "edge-credential" },
    },
  ];

  for (const example of cases) {
    await t.test(example.name, async (caseContext) => {
      const fixture = renewalFixture(caseContext, example.authority, example.expected),
        status = await fixture.service.status(fixture.root);
      assert.equal(status.authenticated, true);
      assert.deepEqual(fixture.requests, [
        { clientId: example.expected.clientId, clientSecret: example.expected.clientSecret },
      ]);
      assert.equal(JSON.parse(fixture.store.read()!).refreshToken, "refresh-next");
    });
  }
});

test("a center-rejected access token forces one refresh while local exp is still in the future", async (t) => {
  const fixture = renewalFixture(
    t,
    { clientId: "harness-gui", clientSecret: "gui-client-secret" },
    { clientId: "harness-gui", clientSecret: "gui-client-secret" },
    100_000,
  );
  const bound = await fixture.service.bind(
    { transportKind: "unix-socket" },
    fixture.root,
    false,
    "expired-access-token",
  );
  assert.notEqual(bound.oidcPrincipal?.accessToken, "expired-access-token");
  assert.equal(fixture.requests.length, 1);
  const renewed = JSON.parse(fixture.store.read()!) as { readonly refreshToken: string; readonly expiresAt: number };
  assert.equal(renewed.refreshToken, "refresh-next");
  assert.equal(renewed.expiresAt, 1_170_000, "JWT exp caps expiry with a 30 second clock-skew margin");
  await fixture.service.close();
});

test("a background renewal refreshes a session before its local expiry margin", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fixture = renewalFixture(
    t,
    { clientId: "harness-gui", clientSecret: "gui-client-secret" },
    { clientId: "harness-gui", clientSecret: "gui-client-secret" },
    100_000,
  );
  await fixture.service.status(fixture.root);
  assert.equal(fixture.requests.length, 0);
  fixture.setNow(71_000);
  t.mock.timers.tick(10_000);
  await fixture.refreshWritten;
  assert.equal(fixture.requests.length, 1);
  assert.equal(JSON.parse(fixture.store.read()!).refreshToken, "refresh-next");
  await fixture.service.close();
  t.mock.timers.tick(10_000);
  assert.equal(fixture.requests.length, 1, "closing the service removes the background renewal timer");
});

function rotatingRefreshFixture(
  t: TestContext,
  options: { readonly useFileStore: boolean; readonly expiresIn?: number },
) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-rotating-race-")),
    issuer = "https://identity.example.test/realms/harness",
    authority: OidcLoginAuthority = {
      url: "https://identity.example.test",
      realm: "harness",
      clientId: "harness-node-edge-1",
      clientSecret: "node-secret",
    },
    expiresIn = options.expiresIn ?? 300;
  mkdirSync(path.join(root, "rbac"), { recursive: true });
  writeFileSync(
    path.join(root, "rbac", "config.json"),
    JSON.stringify({ mode: "external", url: authority.url, realm: authority.realm }),
  );
  t.after(() => removeTempRepository(root));

  let now = 10_000,
    serial = 1,
    activeRefreshToken = "refresh-1",
    revokedAll = false,
    refreshCalls = 0,
    refreshDelayGate: (() => Promise<void>) | undefined;
  let memoryPayload: string | undefined;

  const initialSession = JSON.stringify({
    schema: "harness-oidc-session/v3",
    issuer,
    accessToken: `x.${Buffer.from(JSON.stringify({ iss: issuer, serial: 1 })).toString("base64url")}.x`,
    refreshToken: activeRefreshToken,
    subject: "subject-edge",
    personId: "person-edge",
    expiresAt: now - 1_000,
    accessTokenLifespanMs: expiresIn * 1_000,
    sessionExpiresAt: null,
    roles: [],
    loginTarget: root,
    authority: { url: authority.url, realm: authority.realm, clientId: authority.clientId },
  });

  if (options.useFileStore) {
    managedRbacSessionStore(root, issuer, authority.realm).write(initialSession);
  } else {
    memoryPayload = initialSession;
  }

  const makeService = () => {
    const selections = new Map<string, { readonly authority: OidcLoginAuthority; readonly issuer: string }>([
      [root, { authority, issuer }],
    ]);
    // Separate store wrapper per service when testing unlocked in-memory race fallback.
    const memoryStore: OidcSessionStorePort = {
      read: () => memoryPayload,
      write: (value) => {
        memoryPayload = value;
      },
      delete: () => {
        memoryPayload = undefined;
      },
      retireBootstrap: () => {},
    };
    const host: KeycloakSessionHost = {
      centers: {
        read: (target) => selections.get(target ?? ""),
        write: (target, selection) => selections.set(target ?? "", selection),
      },
      readFleetEdgeConfig: () => ({
        repoId: "repo-a",
        host: "127.0.0.1",
        port: 443,
        caPath: path.join(root, "ca.pem"),
        nodeId: "edge-1",
        credential: "node-secret",
      }),
      readFleetLoginAuthorityClient: async () => authority,
      reportFleetDeviceLogin: async () => {},
      errorMessageWithCause: (error) => String(error),
      rootCaFromCertificateChain: () => undefined,
      systemCaCertificates: () => [],
      probeSystemCaTrust: async () => true,
      fetchWithTlsCa: (fetcher, _ca, input, init) => fetcher(input, init),
    };
    return new OidcSessionService(root, host, {
      now: () => now,
      ...(options.useFileStore ? {} : { sessionStore: () => memoryStore }),
      fetch: async (input, init) => {
        if (String(input).endsWith("/.well-known/openid-configuration")) return Response.json({ issuer });
        const form = init?.body as URLSearchParams;
        assert.equal(form.get("grant_type"), "refresh_token");
        refreshCalls += 1;
        if (refreshDelayGate) await refreshDelayGate();
        const presented = form.get("refresh_token");
        // Simulate Keycloak revoke_refresh_token = true (single-use rotating refresh tokens).
        if (revokedAll || presented !== activeRefreshToken) {
          return Response.json({ error: "invalid_grant", error_description: "Token is not active" }, { status: 400 });
        }
        serial += 1;
        activeRefreshToken = `refresh-${serial}`;
        return Response.json({
          access_token: `x.${Buffer.from(JSON.stringify({ iss: issuer, serial, exp: (now + expiresIn * 1_000) / 1_000 })).toString("base64url")}.x`,
          refresh_token: activeRefreshToken,
          expires_in: expiresIn,
          refresh_expires_in: 0,
          scope: "openid profile email offline_access",
        });
      },
    });
  };

  return {
    root,
    issuer,
    realm: authority.realm,
    makeService,
    readStored: () =>
      options.useFileStore ? managedRbacSessionStore(root, issuer, authority.realm).read() : memoryPayload,
    setNow: (value: number) => {
      now = value;
    },
    getNow: () => now,
    getRefreshCalls: () => refreshCalls,
    revokeAll: () => {
      revokedAll = true;
    },
    setRefreshDelayGate: (gate: (() => Promise<void>) | undefined) => {
      refreshDelayGate = gate;
    },
  };
}

test("concurrent OidcSessionService instances share file lock and rotate refresh token once", async (t) => {
  const f = rotatingRefreshFixture(t, { useFileStore: true }),
    serviceA = f.makeService(),
    serviceB = f.makeService();
  let releaseRefresh!: () => void;
  const entered = new Promise<void>((resolve) => {
    f.setRefreshDelayGate(async () => {
      resolve();
      await new Promise<void>((done) => {
        releaseRefresh = done;
      });
    });
  });

  const bindA = serviceA.bind({ transportKind: "unix-socket" }, f.root);
  await entered;
  const bindB = serviceB.bind({ transportKind: "unix-socket" }, f.root);
  releaseRefresh();

  const [boundA, boundB] = await Promise.all([bindA, bindB]);
  assert.equal(
    f.getRefreshCalls(),
    1,
    "cross-process lock must coalesce concurrent rotating refresh into one Keycloak call",
  );
  assert.equal(boundA.oidcPrincipal?.personId, "person-edge");
  assert.equal(boundB.oidcPrincipal?.personId, "person-edge");
  assert.equal(boundA.oidcPrincipal?.accessToken, boundB.oidcPrincipal?.accessToken);
  const stored = JSON.parse(f.readStored()!);
  assert.equal(stored.refreshToken, "refresh-2");
  assert.equal(stored.sessionExpiresAt, null, "90-day offline session must remain intact");
});

test("unlocked racing instance receiving invalid_grant adopts sibling rotated session", async (t) => {
  const f = rotatingRefreshFixture(t, { useFileStore: false }),
    serviceA = f.makeService(),
    serviceB = f.makeService();
  let calls = 0;
  let releaseBoth!: () => void;
  const bothInFlight = new Promise<void>((resolve) => {
    const barrier = new Promise<void>((done) => {
      releaseBoth = done;
    });
    f.setRefreshDelayGate(async () => {
      calls += 1;
      if (calls === 2) resolve();
      await barrier;
      if (calls === 2) {
        // Ensure serviceB observes Keycloak's invalid_grant AFTER serviceA writes refresh-2 to disk.
        await new Promise((done) => setImmediate(done));
      }
    });
  });

  const bindA = serviceA.bind({ transportKind: "unix-socket" }, f.root);
  const bindB = serviceB.bind({ transportKind: "unix-socket" }, f.root);
  await bothInFlight;
  releaseBoth();

  const [boundA, boundB] = await Promise.all([bindA, bindB]);
  assert.equal(f.getRefreshCalls(), 2, "both unlocked instances entered Keycloak concurrently");
  assert.equal(boundA.oidcPrincipal?.personId, "person-edge");
  assert.equal(boundB.oidcPrincipal?.personId, "person-edge");
  assert.equal(boundA.oidcPrincipal?.accessToken, boundB.oidcPrincipal?.accessToken);
  assert.equal(
    JSON.parse(f.readStored()!).refreshToken,
    "refresh-2",
    "session must not be deleted on sibling rotation",
  );
});

test("genuinely revoked refresh token with unchanged disk state deletes session and fails closed", async (t) => {
  const f = rotatingRefreshFixture(t, { useFileStore: true }),
    service = f.makeService();
  f.revokeAll();
  const status = await service.status(f.root);
  assert.deepEqual(status, { ok: true, authenticated: false });
  assert.equal(f.readStored(), undefined, "revoked refresh token with unchanged disk state must delete session");
});

test("an offline node session with a 300s access_token_lifespan does not refresh on every call", async (t) => {
  const f = rotatingRefreshFixture(t, { useFileStore: true, expiresIn: 300 }),
    service = f.makeService();
  const first = await service.bind({ transportKind: "unix-socket" }, f.root);
  assert.ok(first.oidcPrincipal);
  assert.equal(f.getRefreshCalls(), 1);

  // 10s later (290s remaining out of 300s): must reuse the valid access token without refreshing.
  f.setNow(f.getNow() + 10_000);
  const reused = await service.bind({ transportKind: "unix-socket" }, f.root);
  assert.equal(reused.oidcPrincipal?.accessToken, first.oidcPrincipal?.accessToken);
  assert.equal(f.getRefreshCalls(), 1, "300s token must not trigger immediate renewal on every bind");

  // 210s after issue (90s remaining <= 100s bounded margin): renews proactively before expiry.
  f.setNow(f.getNow() + 200_000);
  const renewed = await service.bind({ transportKind: "unix-socket" }, f.root);
  assert.notEqual(renewed.oidcPrincipal?.accessToken, first.oidcPrincipal?.accessToken);
  assert.equal(f.getRefreshCalls(), 2);
});

test("withSessionFileLock recovers stale dead-PID and expired locks on Windows/POSIX", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ha-oidc-lock-"));
  t.after(() => removeTempRepository(dir));
  const lockFile = path.join(dir, "session.json.lock");

  // Dead PID stale lock is reclaimed immediately.
  writeFileSync(lockFile, JSON.stringify({ pid: 999_999_999, token: "dead-owner", acquiredAt: Date.now() }));
  const deadResult = await withSessionFileLock(lockFile, async () => "reclaimed-dead");
  assert.equal(deadResult, "reclaimed-dead");
  assert.equal(existsSync(lockFile), false, "lockfile must be removed after release");

  // Expired-age lock (even with current live PID) is reclaimed once past staleLockMs.
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: "aged-owner", acquiredAt: Date.now() - 60_000 }));
  const agedResult = await withSessionFileLock(lockFile, async () => "reclaimed-aged", { staleLockMs: 1_000 });
  assert.equal(agedResult, "reclaimed-aged");
  assert.equal(existsSync(lockFile), false);
});

test("beginDevice retries transient pre-response ECONNRESET and fails fast on TLS cert errors", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-login-econnreset-"));
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "rbac"), { recursive: true });
  writeFileSync(path.join(root, "rbac", "config.json"), JSON.stringify({ mode: "external" }));

  const issuer = "https://identity.example.test/realms/harness",
    authority: OidcLoginAuthority = {
      url: "https://identity.example.test",
      realm: "harness",
      clientId: "harness-node-edge-1",
      clientSecret: "node-secret",
    },
    selections = new Map<string, { readonly authority: OidcLoginAuthority; readonly issuer: string }>();

  let now = 1_000,
    authorityAttempts = 0,
    discoveryAttempts = 0,
    deviceAttempts = 0,
    reportAttempts = 0,
    userinfoAttempts = 0;

  const tlsResetError = () =>
    Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), {
      code: "ECONNRESET",
    });

  const host: KeycloakSessionHost = {
    centers: {
      read: (target) => selections.get(target ?? ""),
      write: (target, selection) => selections.set(target ?? "", selection),
    },
    readFleetEdgeConfig: () => ({
      repoId: "repo-a",
      host: "10.0.0.1",
      port: 443,
      caPath: path.join(root, "ca.pem"),
      nodeId: "edge-1",
      credential: "node-secret",
    }),
    readFleetLoginAuthorityClient: async () => {
      authorityAttempts += 1;
      if (authorityAttempts <= 2) throw tlsResetError();
      return authority;
    },
    reportFleetDeviceLogin: async () => {
      reportAttempts += 1;
      if (reportAttempts === 1) throw tlsResetError();
    },
    errorMessageWithCause: (error) => String(error),
    rootCaFromCertificateChain: () => undefined,
    systemCaCertificates: () => [],
    probeSystemCaTrust: async () => true,
    fetchWithTlsCa: (fetcher, _ca, input, init) => fetcher(input, init),
  };

  writeFileSync(path.join(root, "ca.pem"), "test-ca");
  const service = new OidcSessionService(root, host, {
    now: () => now,
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/.well-known/openid-configuration")) {
        discoveryAttempts += 1;
        if (discoveryAttempts === 1) throw new TypeError("fetch failed", { cause: tlsResetError() });
        return Response.json({ issuer });
      }
      if (url.endsWith("/auth/device")) {
        deviceAttempts += 1;
        if (deviceAttempts === 1) throw new TypeError("fetch failed", { cause: tlsResetError() });
        return Response.json({
          device_code: "dev-1",
          user_code: "EASY-TIER",
          verification_uri: `${issuer}/device`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (url.endsWith("/token")) {
        return Response.json({
          access_token: `x.${Buffer.from(JSON.stringify({ iss: issuer, exp: Math.ceil((now + 300_000) / 1_000) })).toString("base64url")}.x`,
          refresh_token: "refresh-login-1",
          expires_in: 300,
          refresh_expires_in: 0,
          scope: "openid profile email offline_access",
        });
      }
      if (url.endsWith("/userinfo")) {
        userinfoAttempts += 1;
        if (userinfoAttempts === 1) throw new TypeError("fetch failed", { cause: tlsResetError() });
        return Response.json({ sub: "sub-1", harness_person_id: "person-1" });
      }
      throw new Error(`unexpected URL: ${url}`);
    },
  });

  const begun = await service.beginDevice(root);
  assert.equal(begun.ok, true);
  assert.equal(begun.userCode, "EASY-TIER");
  assert.equal(authorityAttempts, 3, "readFleetLoginAuthorityClient retried transient TLS ECONNRESET");
  assert.equal(discoveryAttempts, 2, "OIDC discovery retried transient ECONNRESET");
  assert.equal(deviceAttempts, 2, "device authorization retried transient ECONNRESET");
  assert.equal(reportAttempts, 2, "reportFleetDeviceLogin retried transient TLS ECONNRESET");

  now += 2_000;
  const completed = await service.pollDevice();
  assert.equal(completed.authenticated, true);
  assert.equal(completed.personId, "person-1");
  assert.equal(userinfoAttempts, 2, "userinfo retried transient ECONNRESET");

  // Exhausting retries on persistent TLS ECONNRESET surfaces oidc_device_transport_unavailable with diagnostics.
  const alwaysResetHost: KeycloakSessionHost = {
    ...host,
    readFleetLoginAuthorityClient: async () => {
      throw tlsResetError();
    },
  };
  const failingService = new OidcSessionService(root, alwaysResetHost, { now: () => now });
  await assert.rejects(failingService.beginDevice(root), (error: unknown) => {
    const codedError = error as Error & { code?: string };
    assert.equal(codedError.code, "oidc_device_transport_unavailable");
    assert.match(codedError.message, /4 attempts.*ECONNRESET/u);
    return true;
  });

  // TLS certificate errors must NEVER retry and must fail fast with keycloak_tls_certificate_error.
  let certAttempts = 0;
  const certService = new OidcSessionService(root, host, {
    now: () => now,
    fetch: async () => {
      certAttempts += 1;
      throw Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" });
    },
  });
  await assert.rejects(certService.beginDevice(root, authority), { code: "keycloak_tls_certificate_error" });
  assert.equal(certAttempts, 1, "TLS certificate errors must fail closed on first attempt without retrying");
});

test("bind refreshes a non-lapsing rejected access token once across concurrent callers and fails closed on invalid_grant", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-rejected-refresh-")),
    issuer = "https://identity.example.test/realms/harness",
    authority = { url: "https://identity.example.test", realm: "harness", clientId: "harness-node-node-a" };
  mkdirSync(root, { recursive: true });
  writeFileSync(
    path.join(root, "fleet-edge.json"),
    JSON.stringify({
      schema: "fleet-edge-config/v1",
      repoId: "repo-a",
      host: "edge.example.test",
      port: 443,
      caPath: path.join(root, "edge-ca.pem"),
      nodeId: "node-a",
      credential: "edge-credential",
      viewRoot: root,
      quotaBytes: 1_024,
    }),
  );
  t.after(() => removeTempRepository(root));

  let stored: string | undefined = JSON.stringify({
    schema: "harness-oidc-session/v3",
    issuer,
    accessToken: "token-v1",
    refreshToken: "refresh-v1",
    subject: "subject-a",
    personId: "person-a",
    expiresAt: 1_000_000,
    accessTokenLifespanMs: 300_000,
    sessionExpiresAt: null,
    roles: [],
    loginTarget: root,
    authority,
  });
  const store: OidcSessionStorePort = {
    read: () => stored,
    write: (value: string) => {
      stored = value;
    },
    delete: () => {
      stored = undefined;
    },
    retireBootstrap: () => {},
  };
  const selections = new Map<string, { readonly authority: OidcLoginAuthority; readonly issuer: string }>([
    [root, { authority, issuer }],
  ]);
  const host: KeycloakSessionHost = {
    centers: {
      read: (target) => selections.get(target ?? ""),
      write: (target, selection) => selections.set(target ?? "", selection),
    },
    readFleetEdgeConfig: (target) => {
      const file = path.join(target, "fleet-edge.json");
      return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as KeycloakEdgeLogin) : null;
    },
    readFleetLoginAuthorityClient: async () => authority,
    reportFleetDeviceLogin: async () => {},
    errorMessageWithCause: (error) => String(error),
    rootCaFromCertificateChain: () => undefined,
    systemCaCertificates: () => [],
    probeSystemCaTrust: async () => true,
    fetchWithTlsCa: (fetcher, _ca, input, init) => fetcher(input, init),
  };

  let refreshMode: "ok" | "invalid_grant" = "ok";
  let refreshCalls = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const service = new OidcSessionService(root, host, {
    now: () => 1_000,
    sessionStore: () => store,
    fetch: async (_input, init) => {
      refreshCalls += 1;
      const form = init?.body as URLSearchParams;
      assert.equal(form.get("grant_type"), "refresh_token");
      if (refreshMode === "ok") {
        await refreshGate;
        return Response.json({
          access_token: `token-v2.${Buffer.from(JSON.stringify({ iss: issuer })).toString("base64url")}.sig`,
          refresh_token: "refresh-v2",
          expires_in: 300,
          refresh_expires_in: 0,
          scope: "openid profile email offline_access",
        });
      }
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    },
  });

  // Without rejectedAccessToken, non-lapsing token-v1 is reused directly.
  const cached = await service.bind({ transportKind: "unix-socket" }, root);
  assert.equal(cached.oidcPrincipal?.accessToken, "token-v1");
  assert.equal(refreshCalls, 0);

  // Three concurrent callers rejecting token-v1 share ONE refresh grant.
  const pending = Promise.all([
    service.bind({ transportKind: "unix-socket" }, root, false, "token-v1"),
    service.bind({ transportKind: "unix-socket" }, root, false, "token-v1"),
    service.bind({ transportKind: "unix-socket" }, root, false, "token-v1"),
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  releaseRefresh();
  const bound = await pending;
  assert.equal(refreshCalls, 1, "concurrent rejectedAccessToken refreshes must deduplicate to 1 Keycloak request");
  for (const item of bound) assert.match(String(item.oidcPrincipal?.accessToken), /^token-v2\./u);

  // A late caller still naming stale token-v1 adopts token-v2 without refreshing again.
  const adopted = await service.bind({ transportKind: "unix-socket" }, root, false, "token-v1");
  assert.match(String(adopted.oidcPrincipal?.accessToken), /^token-v2\./u);
  assert.equal(refreshCalls, 1);

  // Negative control: rejecting the current token when refresh_token is invalid clears session once without looping.
  refreshMode = "invalid_grant";
  const currentToken = adopted.oidcPrincipal!.accessToken;
  await assert.rejects(service.bind({ transportKind: "unix-socket" }, root, false, currentToken), {
    code: "human_confirmation_required",
  });
  assert.equal(stored, undefined, "invalid_grant clears the dead session");
  assert.equal(refreshCalls, 2);
});

function edgeOverlayRenewalFixture(
  t: TestContext,
  options: {
    readonly issuer?: string;
    readonly storedAuthority: {
      readonly url: string;
      readonly clientId?: string;
      readonly clientSecret?: string;
      readonly servername?: string;
      readonly certificate?: string;
    };
    readonly edge: KeycloakEdgeLogin | null;
  },
) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-edge-overlay-")),
    issuer = options.issuer ?? "https://10.211.55.2:18544/realms/harness",
    selectionAuthority: OidcLoginAuthority = {
      url: "https://127.0.0.1:18544",
      realm: "harness",
      clientId: options.storedAuthority.clientId ?? "harness-gui",
      servername: "10.211.55.2",
    };
  t.after(() => removeTempRepository(root));

  let stored: string | undefined = JSON.stringify({
    schema: "harness-oidc-session/v3",
    issuer,
    accessToken: "expired-access-token",
    refreshToken: "refresh-v1",
    subject: "subject-edge-overlay",
    personId: "person-edge-overlay",
    expiresAt: 500,
    sessionExpiresAt: null,
    roles: [],
    loginTarget: root,
    authority: options.storedAuthority,
  });
  const store: OidcSessionStorePort = {
    read: () => stored,
    write: (value: string) => {
      stored = value;
    },
    delete: () => {
      stored = undefined;
    },
    retireBootstrap: () => {},
  };
  const selections = new Map<string, { readonly authority: OidcLoginAuthority; readonly issuer: string }>([
    [root, { authority: selectionAuthority, issuer }],
  ]);
  const calls: Array<{
    readonly url: string;
    readonly ca: string | readonly string[];
    readonly servername?: string;
    readonly clientId: string | null;
    readonly clientSecret: string | null;
  }> = [];
  const host: KeycloakSessionHost = {
    centers: {
      read: (target) => selections.get(target ?? ""),
      write: (target, selection) => selections.set(target ?? "", selection),
    },
    readFleetEdgeConfig: (target) => (target === root ? options.edge : null),
    readFleetLoginAuthorityClient: async () => selectionAuthority,
    reportFleetDeviceLogin: async () => {},
    errorMessageWithCause: (error) => String(error),
    rootCaFromCertificateChain: () => undefined,
    systemCaCertificates: () => ["system-ca"],
    probeSystemCaTrust: async () => true,
    fetchWithTlsCa: (fetcher, ca, input, init, servername) => {
      const form = init?.body as URLSearchParams | undefined;
      calls.push({
        url: String(input),
        ca,
        servername,
        clientId: form?.get("client_id") ?? null,
        clientSecret: form?.get("client_secret") ?? null,
      });
      return fetcher(input, init);
    },
  };
  const service = new OidcSessionService(root, host, {
    now: () => 1_000,
    sessionStore: () => store,
    fetch: async (input) => {
      const url = String(input);
      if (url.startsWith("https://127.0.0.1:59094/")) {
        // Simulates retired ssh-reverse loopback port refusing connections unless intentionally expected.
        if (options.edge?.loginUrl === "https://127.0.0.1:18544")
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:59094"), { code: "ECONNREFUSED" }),
          });
      }
      return Response.json({
        access_token: `x.${Buffer.from(JSON.stringify({ iss: issuer, exp: 3_600 })).toString("base64url")}.x`,
        refresh_token: "refresh-v2",
        expires_in: 3_600,
        refresh_expires_in: 0,
        scope: "openid profile email offline_access",
      });
    },
  });
  return { root, service, calls, readStored: () => (stored ? JSON.parse(stored) : undefined) };
}

test("renewal overlays current same-issuer fleet-edge loginUrl, servername, and certificate and persists healed authority", async (t) => {
  const newCert = "-----BEGIN CERTIFICATE-----\nNEW-EASYTIER-CERT\n-----END CERTIFICATE-----";
  const oldCert = "-----BEGIN CERTIFICATE-----\nOLD-SSH-REVERSE-CERT\n-----END CERTIFICATE-----";
  const edgeBase: KeycloakEdgeLogin = {
    repoId: "lab-next",
    host: "127.0.0.1",
    port: 18543,
    caPath: "/tmp/ca.pem",
    nodeId: "node-lab",
    credential: "node-edge-credential",
    loginUrl: "https://127.0.0.1:18544",
    loginServername: "10.211.55.2",
    loginBrowserUrl: "https://10.211.55.2:18544",
    loginCertificate: newCert,
  };

  await t.test(
    "harness-gui session heals retired port 59094 to migrated 18544 and persists back to store",
    async (st) => {
      const f = edgeOverlayRenewalFixture(st, {
        storedAuthority: {
          url: "https://127.0.0.1:59094/realms/harness",
          clientId: "harness-gui",
          clientSecret: "gui-secret",
          servername: "10.211.55.2",
          certificate: oldCert,
        },
        edge: edgeBase,
      });
      const status = await f.service.status(f.root);
      assert.equal(status.authenticated, true);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.calls[0], {
        url: "https://127.0.0.1:18544/realms/harness/protocol/openid-connect/token",
        ca: newCert,
        servername: "10.211.55.2",
        clientId: "harness-gui",
        clientSecret: "gui-secret",
      });
      const persisted = f.readStored() as {
        readonly refreshToken: string;
        readonly authority: {
          readonly url: string;
          readonly clientId: string;
          readonly clientSecret?: string;
          readonly servername?: string;
          readonly certificate?: string;
        };
      };
      assert.equal(persisted.refreshToken, "refresh-v2");
      assert.equal(persisted.authority.url, "https://127.0.0.1:18544/realms/harness");
      assert.equal(persisted.authority.clientId, "harness-gui");
      assert.equal(persisted.authority.clientSecret, "gui-secret");
      assert.equal(persisted.authority.servername, "10.211.55.2");
      assert.equal(persisted.authority.certificate, newCert);
      await f.service.close();
    },
  );

  await t.test(
    "harness-node session overlays migrated transport while preserving node credential refresh",
    async (st) => {
      const f = edgeOverlayRenewalFixture(st, {
        storedAuthority: {
          url: "https://127.0.0.1:59094/realms/harness",
          clientId: "harness-node-old",
          servername: "10.211.55.2",
          certificate: oldCert,
        },
        edge: edgeBase,
      });
      const status = await f.service.status(f.root);
      assert.equal(status.authenticated, true);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.calls[0], {
        url: "https://127.0.0.1:18544/realms/harness/protocol/openid-connect/token",
        ca: newCert,
        servername: "10.211.55.2",
        clientId: "harness-node-node-lab",
        clientSecret: "node-edge-credential",
      });
      const persisted = f.readStored() as { readonly authority: { readonly url: string; readonly clientId: string } };
      assert.equal(persisted.authority.url, "https://127.0.0.1:18544/realms/harness");
      assert.equal(persisted.authority.clientId, "harness-node-node-lab");
      await f.service.close();
    },
  );

  await t.test("case-insensitive issuer host and direct loginUrl without loginServername match", async (st) => {
    const f = edgeOverlayRenewalFixture(st, {
      issuer: "https://Center.Example.Test:18544/realms/harness",
      storedAuthority: {
        url: "https://127.0.0.1:59094/realms/harness",
        clientId: "harness-gui",
        servername: "center.example.test",
        certificate: oldCert,
      },
      edge: {
        repoId: "lab-next",
        host: "center.example.test",
        port: 18543,
        caPath: "/tmp/ca.pem",
        nodeId: "node-lab",
        credential: "node-edge-credential",
        loginUrl: "https://CENTER.EXAMPLE.TEST:18544",
        loginCertificate: newCert,
      },
    });
    const status = await f.service.status(f.root);
    assert.equal(status.authenticated, true);
    assert.equal(f.calls[0]?.url, "https://CENTER.EXAMPLE.TEST:18544/realms/harness/protocol/openid-connect/token");
    assert.equal(f.calls[0]?.ca, newCert);
    await f.service.close();
  });

  await t.test("logout also routes revocation through the migrated same-issuer edge loginUrl", async (st) => {
    const f = edgeOverlayRenewalFixture(st, {
      storedAuthority: {
        url: "https://127.0.0.1:59094/realms/harness",
        clientId: "harness-gui",
        servername: "10.211.55.2",
        certificate: oldCert,
      },
      edge: edgeBase,
    });
    const out = await f.service.logout(f.root);
    assert.deepEqual(out, { ok: true, authenticated: false });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]?.url, "https://127.0.0.1:18544/realms/harness/protocol/openid-connect/revoke");
    assert.equal(f.calls[0]?.ca, newCert);
    assert.equal(f.calls[0]?.servername, "10.211.55.2");
    await f.service.close();
  });
});

test("renewal does not overlay fleet-edge loginUrl from a different issuer host (negative control)", async (t) => {
  const oldCert = "-----BEGIN CERTIFICATE-----\nORIGINAL-CENTER-CERT\n-----END CERTIFICATE-----";
  const otherCert = "-----BEGIN CERTIFICATE-----\nOTHER-CENTER-CERT\n-----END CERTIFICATE-----";

  const cases: Array<{ readonly name: string; readonly edge: KeycloakEdgeLogin }> = [
    {
      name: "mismatched loginServername",
      edge: {
        repoId: "lab-next",
        host: "other-center.local",
        port: 18543,
        caPath: "/tmp/ca.pem",
        nodeId: "node-other",
        credential: "other-cred",
        loginUrl: "https://127.0.0.1:19999",
        loginServername: "other-center.local",
        loginCertificate: otherCert,
      },
    },
    {
      name: "mismatched loginUrl hostname without loginServername",
      edge: {
        repoId: "lab-next",
        host: "other-center.local",
        port: 18543,
        caPath: "/tmp/ca.pem",
        nodeId: "node-other",
        credential: "other-cred",
        loginUrl: "https://other-center.local:18544",
        loginCertificate: otherCert,
      },
    },
  ];

  for (const example of cases) {
    await t.test(example.name, async (st) => {
      const f = edgeOverlayRenewalFixture(st, {
        storedAuthority: {
          url: "https://127.0.0.1:59094/realms/harness",
          clientId: "harness-gui",
          servername: "10.211.55.2",
          certificate: oldCert,
        },
        edge: example.edge,
      });
      const status = await f.service.status(f.root);
      assert.equal(status.authenticated, true);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.calls[0], {
        url: "https://127.0.0.1:59094/realms/harness/protocol/openid-connect/token",
        ca: oldCert,
        servername: "10.211.55.2",
        clientId: "harness-gui",
        clientSecret: null,
      });
      const persisted = f.readStored() as {
        readonly authority: { readonly url: string; readonly servername?: string; readonly certificate?: string };
      };
      assert.equal(persisted.authority.url, "https://127.0.0.1:59094/realms/harness");
      assert.equal(persisted.authority.servername, "10.211.55.2");
      assert.equal(persisted.authority.certificate, oldCert);
      await f.service.close();
    });
  }
});

test("renewal preserves stored authority when fleet-edge config is absent or loginUrl is missing/invalid (negative control)", async (t) => {
  const oldCert = "-----BEGIN CERTIFICATE-----\nORIGINAL-CENTER-CERT\n-----END CERTIFICATE-----";
  const cases: Array<{ readonly name: string; readonly edge: KeycloakEdgeLogin | null }> = [
    { name: "no fleet-edge config", edge: null },
    {
      name: "fleet-edge config without loginUrl",
      edge: {
        repoId: "lab-next",
        host: "127.0.0.1",
        port: 18543,
        caPath: "/tmp/ca.pem",
        nodeId: "node-lab",
        credential: "cred",
        loginServername: "10.211.55.2",
        loginCertificate: "should-not-apply",
      },
    },
    {
      name: "fleet-edge config with non-http(s) loginUrl",
      edge: {
        repoId: "lab-next",
        host: "127.0.0.1",
        port: 18543,
        caPath: "/tmp/ca.pem",
        nodeId: "node-lab",
        credential: "cred",
        loginUrl: "file:///10.211.55.2",
        loginServername: "10.211.55.2",
        loginCertificate: "should-not-apply",
      },
    },
  ];

  for (const example of cases) {
    await t.test(example.name, async (st) => {
      const f = edgeOverlayRenewalFixture(st, {
        storedAuthority: {
          url: "https://127.0.0.1:59094/realms/harness",
          clientId: "harness-gui",
          servername: "10.211.55.2",
          certificate: oldCert,
        },
        edge: example.edge,
      });
      const status = await f.service.status(f.root);
      assert.equal(status.authenticated, true);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.calls[0], {
        url: "https://127.0.0.1:59094/realms/harness/protocol/openid-connect/token",
        ca: oldCert,
        servername: "10.211.55.2",
        clientId: "harness-gui",
        clientSecret: null,
      });
      await f.service.close();
    });
  }
});
