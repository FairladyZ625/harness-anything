// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { type OidcSessionPorts } from "@harness-anything/kernel";
import { identitySessionLifetimePolicy } from "@harness-anything/kernel/internal/domain/managed-identity-policy.ts";
import { localDefaultBinding } from "../src/daemon-host/daemon-host-binding.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// dec_F01770FD0DCF72683B7C4C7A47/CH6: the provider owns offline idle expiration.
function offlineFixture(refreshExpiresIn: number, t: TestContext) {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-oidc-offline-"));
  t.after(() => removeTempRepository(userRoot));
  mkdirSync(path.join(userRoot, "rbac"), { recursive: true });
  writeFileSync(
    path.join(userRoot, "rbac", "config.json"),
    JSON.stringify({ schema: "harness-managed-rbac/v1", mode: "external" }),
  );
  let stored: string | undefined;
  const state = {
    now: Date.now(),
    reachable: true,
    discoveryReachable: true,
    revoked: false,
    refreshes: 0,
    serial: 0,
    refreshError: undefined as string | undefined,
    dropNextRefreshReply: false,
    replayableRefreshToken: undefined as string | undefined,
    replayBudget: 0,
    latestRefreshToken: "",
  };
  const authority = { url: "http://127.0.0.1:8080", realm: "isolated", clientId: "harness-node-a" },
    loginTarget = "/unused-offline-test-edge",
    issuer = `${authority.url}/realms/${authority.realm}`;
  const issue = () => {
    const serial = ++state.serial;
    state.latestRefreshToken = `refresh-${serial}`;
    return Response.json({
      access_token: `x.${Buffer.from(JSON.stringify({ iss: issuer, serial, exp: Math.ceil((state.now + 60_000) / 1_000) })).toString("base64url")}.x`,
      refresh_token: state.latestRefreshToken,
      expires_in: 60,
      refresh_expires_in: refreshExpiresIn,
      scope: "openid profile email offline_access",
    });
  };
  const ports: Partial<OidcSessionPorts> = {
    now: () => state.now,
    loginAuthority: async () => authority,
    reportDevice: async () => {},
    sessionStore: () => ({
      read: () => stored,
      write: (value) => {
        stored = value;
      },
      delete: () => {
        stored = undefined;
      },
      retireBootstrap: () => {},
    }),
    fetch: async (input, init) => {
      if (String(input).endsWith("/.well-known/openid-configuration")) {
        if (!state.discoveryReachable) throw new TypeError("isolated provider discovery unavailable");
        return Response.json({ issuer });
      }
      if (String(input).endsWith("/auth/device"))
        return Response.json({
          device_code: "device-secret",
          user_code: "ABCD-EFGH",
          verification_uri: "http://127.0.0.1:8080/device",
          expires_in: 600,
          interval: 1,
        });
      if (String(input).endsWith("/userinfo")) return Response.json({ sub: "user-a", harness_person_id: "person-a" });
      const form = init?.body as URLSearchParams;
      if (form.get("grant_type") !== "refresh_token") return issue();
      state.refreshes++;
      if (!state.reachable) throw new TypeError("isolated provider unavailable");
      if (state.refreshError) return Response.json({ error: state.refreshError }, { status: 400 });
      const requestedToken = form.get("refresh_token"),
        isReplay = requestedToken === state.replayableRefreshToken && state.replayBudget > 0;
      if (state.dropNextRefreshReply) {
        state.dropNextRefreshReply = false;
        state.replayableRefreshToken = requestedToken ?? undefined;
        state.replayBudget = identitySessionLifetimePolicy.defaultValue.refreshTokenMaxReuse;
        issue();
        throw new TypeError("socket timed out after Keycloak rotated the refresh token");
      }
      if (state.revoked || (requestedToken !== state.latestRefreshToken && !isReplay))
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      if (isReplay) state.replayBudget -= 1;
      return issue();
    },
  };
  const open = () => createIdentitySession(userRoot, ports);
  return { state, open, store: ports.sessionStore!(issuer, authority.realm), loginTarget };
}

for (const refreshExpiresIn of [0, 60]) {
  test(`offline token with refresh_expires_in=${refreshExpiresIn} survives restart and renews once for concurrent uses`, async (t) => {
    const fixture = offlineFixture(refreshExpiresIn, t),
      first = fixture.open();
    await first.beginDevice(fixture.loginTarget);
    fixture.state.now += 1_000;
    const login = await first.pollDevice();
    assert.equal(login.authenticated, true);
    // An offline login reports no locally known deadline; the provider owns idle expiration.
    assert.equal(login.expiresAt, null);
    assert.equal(JSON.stringify(login).includes("refresh-"), false);
    const restarted = fixture.open();
    // The persisted center selection lets a restarted daemon locate this session without discovery.
    fixture.state.discoveryReachable = false;
    fixture.state.now += 86_400_000;
    const [status, binding] = await Promise.all([
      restarted.status(fixture.loginTarget),
      restarted.bind({ transportKind: "unix-socket" }, fixture.loginTarget),
    ]);
    assert.equal(status.authenticated, true);
    assert.equal(status.expiresAt, null);
    assert.equal(binding.oidcPrincipal?.subject, "user-a");
    assert.equal(fixture.state.refreshes, 1);
    fixture.state.now += 60_000;
    assert.equal((await restarted.status(fixture.loginTarget)).authenticated, true);
    assert.equal(fixture.state.refreshes, 2);
  });
}

test("offline network failure preserves credentials and only admits an explicitly selected replica read; provider rejection clears them", async (t) => {
  const fixture = offlineFixture(0, t),
    service = fixture.open();
  await service.beginDevice(fixture.loginTarget);
  fixture.state.now += 1_000;
  await service.pollDevice();
  fixture.state.now += 60_000;
  fixture.state.reachable = false;
  const before = fixture.store.read();
  await assert.rejects(service.status(fixture.loginTarget), { code: "oidc_session_unavailable" });
  assert.equal(fixture.store.read(), before);
  const online = await service.bind({ transportKind: "unix-socket" }, fixture.loginTarget);
  assert.equal(online.oidcPrincipal, undefined);
  assert.equal(online.replicaReadPrincipal, undefined);
  const offline = await service.bind({ transportKind: "unix-socket" }, fixture.loginTarget, true);
  assert.equal(localDefaultBinding(offline, null, true).actor.principal.personId, "person-a");
  assert.throws(() => localDefaultBinding(offline), { code: "authentication_required" });
  fixture.state.reachable = true;
  fixture.state.revoked = true;
  assert.equal((await service.status(fixture.loginTarget)).authenticated, false);
  assert.equal(fixture.store.read(), undefined);
  const refreshes = fixture.state.refreshes;
  assert.equal((await service.status(fixture.loginTarget)).authenticated, false);
  assert.equal(fixture.state.refreshes, refreshes, "do not retry a rejected refresh token");
});

test("offline refresh retries once after a successful rotation loses its response", async (t) => {
  const fixture = offlineFixture(0, t),
    service = fixture.open();
  await service.beginDevice(fixture.loginTarget);
  fixture.state.now += 1_000;
  await service.pollDevice();
  fixture.state.now += 60_000;
  const before = fixture.store.read();
  fixture.state.dropNextRefreshReply = true;
  await assert.rejects(service.status(fixture.loginTarget), { code: "oidc_session_unavailable" });
  assert.equal(fixture.store.read(), before, "a timeout must preserve the exact local session bytes");
  assert.equal(JSON.parse(fixture.store.read()!).refreshToken, "refresh-1");
  assert.equal((await service.status(fixture.loginTarget)).authenticated, true);
  assert.equal(fixture.state.refreshes, 2);
});

test("a non-invalid_grant HTTP 400 preserves an offline session for a later renewal", async (t) => {
  const fixture = offlineFixture(0, t),
    service = fixture.open();
  await service.beginDevice(fixture.loginTarget);
  fixture.state.now += 1_000;
  await service.pollDevice();
  fixture.state.now += 60_000;
  const before = fixture.store.read();
  fixture.state.refreshError = "invalid_request";
  await assert.rejects(service.status(fixture.loginTarget), { code: "oidc_session_unavailable" });
  assert.equal(fixture.store.read(), before);
  fixture.state.refreshError = undefined;
  assert.equal((await service.status(fixture.loginTarget)).authenticated, true);
});
