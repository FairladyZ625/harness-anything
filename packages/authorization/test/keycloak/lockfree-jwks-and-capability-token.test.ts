// harness-test-tier: fast
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { decodeJwt, exportJWK, SignJWT } from "jose";
import { createKeycloakCloudQueryAuthorizer } from "../../src/keycloak/cloud-query-authorizer.ts";
import { KeycloakAuthorityRuntime } from "../../src/keycloak/authority-runtime.ts";
import { KeycloakPolicyAdapter } from "../../src/keycloak/keycloak-policy-adapter.ts";
import { authoritySessionFor, centerCredentialFor } from "../../src/keycloak/issuer-authority.ts";
import { OidcSessionService } from "../../src/keycloak/oidc-session-service.ts";
import { BoundedTtlCache } from "../../src/keycloak/bounded-cache.ts";
import { ExecutionCapabilityAuthority } from "../../src/keycloak/execution-capability-token.ts";
import { verifyFleetHuman, verifyFleetReplica } from "../../src/keycloak/oidc-fleet-principal.ts";
import type { KeycloakSessionHost } from "../../src/keycloak/session-host.ts";
import type { OidcLoginAuthority, OidcSessionStorePort, RuntimeExecutionPrincipal } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

async function makeSigningRealm(issuer: string, kid = "key-v1") {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = await exportJWK(publicKey);
  jwk.kid = kid;
  jwk.use = "sig";
  jwk.alg = "RS256";
  const signToken = (
    claims: Record<string, unknown>,
    options: { readonly expSeconds?: number; readonly iatSeconds?: number; readonly headerKid?: string } = {},
  ) => {
    const nowSec = Math.floor(Date.now() / 1_000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: options.headerKid ?? kid })
      .setIssuer(String(claims.iss ?? issuer))
      .setAudience(claims.aud as string | string[])
      .setSubject(String(claims.sub))
      .setIssuedAt(options.iatSeconds ?? nowSec)
      .setExpirationTime(options.expSeconds ?? nowSec + 300)
      .sign(privateKey);
  };
  return { jwk, privateKey, signToken };
}

function makeHost(root: string, authority: OidcLoginAuthority, issuer: string): KeycloakSessionHost {
  const selections = new Map<string, { readonly authority: OidcLoginAuthority; readonly issuer: string }>([
    ["", { authority, issuer }],
    [root, { authority, issuer }],
  ]);
  return {
    centers: {
      read: (target) => selections.get(target ?? ""),
      write: (target, selection) => selections.set(target ?? "", selection),
    },
    readFleetEdgeConfig: () => null,
    readFleetLoginAuthorityClient: async () => authority,
    reportFleetDeviceLogin: async () => {},
    errorMessageWithCause: (error) => String(error),
    rootCaFromCertificateChain: () => undefined,
    systemCaCertificates: () => [],
    probeSystemCaTrust: async () => true,
    fetchWithTlsCa: (fetcher, _ca, input, init) => fetcher(input, init),
  };
}

test("Evidence 1: hung admin/device serialize queue never blocks concurrent fleet-tls JWKS verification and warm cache makes 0 Keycloak HTTP calls", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-lockfree-jwks-"));
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "rbac"), { recursive: true });
  const url = "https://identity.example.test",
    realm = "harness",
    issuer = `${url}/realms/${realm}`;
  writeFileSync(path.join(root, "rbac", "config.json"), JSON.stringify({ mode: "external", url, realm }));
  writeFileSync(path.join(root, "rbac", "center-client-secret"), "center-secret-lockfree");

  const keyV1 = await makeSigningRealm(issuer, "kid-1");
  const keyV2 = await makeSigningRealm(issuer, "kid-2");
  let activeJwks = [keyV1.jwk];
  let now = Date.now();
  const httpLog: string[] = [];

  const service = new OidcSessionService(root, makeHost(root, { url, realm, clientId: "harness-gui" }, issuer), {
    now: () => now,
    fetch: async (input) => {
      const target = String(input);
      httpLog.push(target);
      if (target.endsWith("/protocol/openid-connect/certs")) return Response.json({ keys: activeJwks });
      if (target.endsWith("/protocol/openid-connect/token"))
        return Response.json({ access_token: "center-admin-token", expires_in: 300 });
      if (target.includes("/admin/realms/harness/users/"))
        return Response.json({ enabled: true, attributes: { harness_person_id: ["person-alice"] } });
      throw new Error(`Unexpected Keycloak request: ${target}`);
    },
  });
  t.after(() => service.close());

  const nowSec = Math.floor(now / 1_000);
  const validToken = await keyV1.signToken(
    {
      iss: issuer,
      aud: ["harness-center"],
      sub: "user-alice",
      azp: "harness-node-edge-1",
      harness_person_id: "person-alice",
      scope: "openid profile",
    },
    { iatSeconds: nowSec - 5, expSeconds: nowSec + 300 },
  );

  // Warm JWKS + user status cache once.
  const warmed = await service.bind({
    transportKind: "fleet-tls",
    humanAccessToken: validToken,
    nodePrincipal: { nodeId: "edge-1", personId: "person-alice" },
  });
  assert.equal(warmed.oidcPrincipal?.personId, "person-alice");
  assert.equal(
    httpLog.filter((u) => u.endsWith("/token/introspect")).length,
    0,
    "signed JWT must never call /token/introspect",
  );

  // Hold the global serialize write queue indefinitely (simulating a 5s+ hung admin/device operation).
  let releaseHungQueue!: () => void;
  let enteredQueue!: () => void;
  const queueEntered = new Promise<void>((resolve) => {
    enteredQueue = resolve;
  });
  const hungQueue = service.serialize(async () => {
    enteredQueue();
    await new Promise<void>((resolve) => {
      releaseHungQueue = resolve;
    });
    return "hung-done";
  });
  await queueEntered;

  // Fire 20 concurrent fleet-tls human verifications while serialize() is blocked:
  // all 20 must complete immediately with ZERO Keycloak HTTP calls!
  httpLog.length = 0;
  const concurrentResults = await Promise.all(
    Array.from({ length: 20 }, () =>
      service.bind({
        transportKind: "fleet-tls",
        humanAccessToken: validToken,
        nodePrincipal: { nodeId: "edge-1", personId: "person-alice" },
      }),
    ),
  );
  assert.equal(concurrentResults.length, 20);
  for (const bound of concurrentResults) {
    assert.equal(bound.oidcPrincipal?.personId, "person-alice");
    assert.equal(bound.oidcPrincipal?.subject, "user-alice");
  }
  assert.equal(httpLog.length, 0, "warm-cache concurrent fleet-tls human requests must make 0 Keycloak HTTP calls");

  // Negative controls while still lock-free: tampered signature, alg=none, wrong issuer, wrong audience.
  const tamperedToken = `${validToken.slice(0, -4)}AAAA`;
  const algNoneToken = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${validToken.split(".")[1]!}.sig`;
  const wrongAudToken = await keyV1.signToken(
    {
      iss: issuer,
      aud: ["other-service"],
      sub: "user-alice",
      azp: "harness-node-edge-1",
      harness_person_id: "person-alice",
    },
    { iatSeconds: nowSec - 5, expSeconds: nowSec + 300 },
  );
  for (const badToken of [tamperedToken, algNoneToken, wrongAudToken]) {
    await assert.rejects(
      service.bind({
        transportKind: "fleet-tls",
        humanAccessToken: badToken,
        nodePrincipal: { nodeId: "edge-1", personId: "person-alice" },
      }),
      { code: "human_confirmation_required" },
    );
  }
  assert.equal(httpLog.length, 0, "rejected JWTs must fail closed locally without falling back to /introspect");

  // Key rotation: unknown kid triggers one cooldown-guarded JWKS refresh and verifies the rotated key.
  now += 6_000;
  activeJwks = [keyV2.jwk];
  const rotatedToken = await keyV2.signToken(
    {
      iss: issuer,
      aud: ["harness-center"],
      sub: "user-alice",
      azp: "harness-node-edge-1",
      harness_person_id: "person-alice",
    },
    { iatSeconds: Math.floor(now / 1_000) - 1, expSeconds: Math.floor(now / 1_000) + 300 },
  );
  const rotatedBound = await service.bind({
    transportKind: "fleet-tls",
    humanAccessToken: rotatedToken,
    nodePrincipal: { nodeId: "edge-1", personId: "person-alice" },
  });
  assert.equal(rotatedBound.oidcPrincipal?.personId, "person-alice");
  assert.equal(httpLog.filter((u) => u.endsWith("/certs")).length, 1);

  // Release the hung serialize() queue at the end.
  releaseHungQueue();
  assert.equal(await hungQueue, "hung-done");
});

test("Evidence 2: fenced capability token seals all CH3 claims, makes 0 Keycloak HTTP calls, and rejects stale claimFence / writerEpoch / revocation epochs", async () => {
  let httpCalls = 0,
    owner = "person-worker";
  const runtime = new KeycloakAuthorityRuntime();
  const adapter = new KeycloakPolicyAdapter(
    { url: "https://center.example.test", realm: "harness", resourceServerClientId: "harness-center" },
    async (input) => {
      httpCalls += 1;
      const target = String(input);
      if (target.includes("/admin/realms/harness/clients?clientId=harness-node-edge-7")) {
        return Response.json([
          {
            id: "node-client-7",
            clientId: "harness-node-edge-7",
            attributes: {
              harness_device: JSON.stringify({
                nodeId: "edge-7",
                personId: owner,
                systemName: "edge-7",
                displayName: "Edge 7",
                platform: "linux",
                registeredAt: "2026-12-09T00:00:00.000Z",
                state: "active",
                revision: 1,
                revocation: "complete",
              }),
            },
          },
        ]);
      }
      if (target.includes("/users?q=")) return Response.json([]);
      return new Response(null, { status: 204 });
    },
    undefined,
    runtime,
  );

  const nowMs = Date.now();
  const principal: RuntimeExecutionPrincipal = {
    personId: "person-worker",
    repoId: "repo-alpha",
    runtimeSessionId: "runtime-1",
    dispatchId: "dispatch-fenced-1",
    taskId: "task-1",
    executionId: "exe-1",
    role: "implementation",
    source: { kind: "node", nodeId: "edge-7" },
    expiresAt: new Date(nowMs + 300_000).toISOString(),
    tenantId: "tenant-a",
    projectId: "project-a",
    claimFence: "exe-1:person-worker:human",
    writerEpoch: 7,
    policyEpoch: adapter.policyEpoch(),
    actionScopes: ["repo-read", "task-write", "task-submit"],
  };

  // Issue capability token: ZERO Keycloak HTTP calls!
  const token = await adapter.issueExecutionCredential("admin-token", principal);
  assert.equal(httpCalls, 0, "issuing a fenced capability token must make 0 Keycloak HTTP calls");

  // Verify all required CH3 claims are present inside the signed JWS.
  const compactJws = token.slice(token.indexOf(":") + 1);
  const decoded = decodeJwt(compactJws);
  assert.equal(decoded.tenantId, "tenant-a");
  assert.equal(decoded.projectId, "project-a");
  assert.equal(decoded.repoId, "repo-alpha");
  assert.equal(decoded.taskId, "task-1");
  assert.equal(decoded.executionId, "exe-1");
  assert.equal(decoded.nodeId, "edge-7");
  assert.equal(decoded.claimFence, "exe-1:person-worker:human");
  assert.equal(decoded.writerEpoch, 7);
  assert.equal(decoded.policyEpoch, 1);
  assert.deepEqual(decoded.actionScopes, ["repo-read", "task-write", "task-submit"]);
  assert.equal(decoded.aud, "harness-center");
  assert.equal(typeof decoded.exp, "number");

  // Cold RPC authenticate populates node status cache once; subsequent RPCs make ZERO Keycloak HTTP calls!
  const firstAuth = await adapter.authenticateExecutionCredential("admin-token", token, {
    nowMs,
    currentFence: { claimFence: "exe-1:person-worker:human", writerEpoch: 7, policyEpoch: adapter.policyEpoch() },
  });
  assert.deepEqual(firstAuth, principal);
  assert.equal(httpCalls, 1, "only 1 cold node-status lookup for node-sourced capability token");

  for (let index = 0; index < 10; index += 1) {
    const warmAuth = await adapter.authenticateExecutionCredential("admin-token", token, {
      nowMs: nowMs + index * 100,
      currentFence: { claimFence: "exe-1:person-worker:human", writerEpoch: 7, policyEpoch: adapter.policyEpoch() },
    });
    assert.equal(warmAuth.dispatchId, principal.dispatchId);
  }
  assert.equal(httpCalls, 1, "warm-cache worker RPC authentication must make 0 additional Keycloak HTTP calls");

  for (let index = 0; index < 10; index += 1) {
    assert.deepEqual(
      await adapter.readExecutionPrincipal("admin-token", principal.dispatchId, {
        nowMs: nowMs + index * 100,
        hostSettlement: true,
      }),
      principal,
    );
  }
  assert.equal(httpCalls, 1, "warm runtime ingress shares the verified owner");

  // Negative control A: task lease preempted (claimFence changed) -> unexpired token immediately rejected!
  await assert.rejects(
    adapter.authenticateExecutionCredential("admin-token", token, {
      nowMs,
      currentFence: { claimFence: "exe-2:person-other:human", writerEpoch: 7, policyEpoch: adapter.policyEpoch() },
    }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "fence-mismatch");
      return true;
    },
  );

  // Negative control B: writerEpoch advanced -> unexpired token immediately rejected!
  await assert.rejects(
    adapter.authenticateExecutionCredential("admin-token", token, {
      nowMs,
      currentFence: { claimFence: "exe-1:person-worker:human", writerEpoch: 8, policyEpoch: adapter.policyEpoch() },
    }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "fence-mismatch");
      return true;
    },
  );

  const read = (at: number) =>
    adapter.readExecutionPrincipal("admin-token", principal.dispatchId, { hostSettlement: true, nowMs: at });
  const rejected = { code: "execution_credential_rejected" };
  owner = "transferred";
  await assert.rejects(read(nowMs + 31_000), rejected);
  assert.equal(httpCalls, 2, "expired node status must be refreshed");
  await assert.rejects(read(nowMs + 31_001), rejected);
  assert.equal(httpCalls, 2, "a cached different owner must still be denied");
  owner = principal.personId;
  runtime.jwks.evictNode("edge-7");
  await read(nowMs + 31_002);
  await read(nowMs + 31_003);
  assert.equal(httpCalls, 3, "a successful owner refresh warms subsequent reads");

  // A queued worker may have waited past a transfer without a local revocation signal.
  owner = "transferred";
  await assert.rejects(
    adapter.readExecutionPrincipal("admin-token", principal.dispatchId, { nowMs: nowMs + 31_003 }),
    rejected,
  );
  assert.equal(httpCalls, 4, "queued publication checks the current directory owner");
  await assert.rejects(read(nowMs + 31_003), rejected);
  assert.equal(httpCalls, 5, "a fresh denial invalidates the former host's cached ownership");

  // Negative control C: node revocation advances policyEpoch -> unexpired token immediately rejected!
  await adapter.revokeNodeConsent("admin-token", "edge-7");
  await assert.rejects(read(nowMs + 31_004), { ...rejected, executionRejectionReason: "revoked" });
  await assert.rejects(
    adapter.authenticateExecutionCredential("admin-token", token, { nowMs: nowMs + 1_000 }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "revoked");
      return true;
    },
  );
});

test("a cached execution owner never authenticates a different replica service account", async () => {
  const url = "https://idp.example",
    realm = "harness",
    clientId = "harness-center",
    now = Date.now(),
    runtime = new KeycloakAuthorityRuntime(),
    { signToken, jwk } = await makeSigningRealm(url + "/realms/" + realm);
  runtime.jwks.setCachedNodeStatus(url, realm, "edge", { personId: "owner", active: true }, now);
  const humanAccessToken = await signToken({ aud: clientId, sub: "wrong-subject", azp: "harness-node-edge" });
  let userLookups = 0;
  await assert.rejects(
    verifyFleetReplica({
      auth: { transportKind: "fleet-tls", humanAccessToken, nodePrincipal: { nodeId: "edge", personId: "owner" } },
      url,
      issuerUrl: url,
      realm,
      clientId,
      now,
      jwksVerifier: runtime.jwks,
      adminAccessToken: "admin-token",
      readNode: async () => ({ personId: "owner", state: "active", revocation: "complete" }),
      fetch: async (input) => {
        if (String(input).endsWith("/certs")) return Response.json({ keys: [jwk] });
        if (String(input).includes("/clients?"))
          return Response.json([
            {
              id: "edge",
              clientId: "harness-node-edge",
              enabled: true,
              serviceAccountsEnabled: true,
              fullScopeAllowed: false,
            },
          ]);
        userLookups++;
        return Response.json({ id: "registered-subject", enabled: true });
      },
    }),
    { code: "fleet_replica_credential_rejected" },
  );
  assert.equal(userLookups, 1);
});

test("Evidence 3: edge offline replicaOnly read grace vs online write fail-closed and explicit 401/revoked rejection", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-offline-replica-regression-"));
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "rbac"), { recursive: true });
  const url = "https://identity.example.test",
    realm = "harness",
    issuer = `${url}/realms/${realm}`,
    authority: OidcLoginAuthority = { url, realm, clientId: "harness-node-edge-offline" };
  writeFileSync(path.join(root, "rbac", "config.json"), JSON.stringify({ mode: "external", url, realm }));

  const now = 100_000;
  let networkMode: "network_down" | "http_503" | "revoked_400" = "network_down";
  let stored: string | undefined = JSON.stringify({
    schema: "harness-oidc-session/v3",
    issuer,
    accessToken: "expired-edge-token",
    refreshToken: "offline-refresh-1",
    subject: "sub-edge",
    personId: "person-edge",
    expiresAt: now - 5_000,
    sessionExpiresAt: null,
    roles: [],
    loginTarget: root,
    authority,
  });
  const store: OidcSessionStorePort = {
    read: () => stored,
    write: (value) => {
      stored = value;
    },
    delete: () => {
      stored = undefined;
    },
    retireBootstrap: () => {},
  };
  const service = new OidcSessionService(root, makeHost(root, authority, issuer), {
    now: () => now,
    sessionStore: () => store,
    fetch: async () => {
      if (networkMode === "network_down") throw new TypeError("center unreachable");
      if (networkMode === "http_503") return new Response("service unavailable", { status: 503 });
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    },
  });
  t.after(() => service.close());

  // 1. Center unreachable (network error): replicaRead=true keeps offline read grace; online bind fails closed.
  const offlineRead = await service.bind({ transportKind: "unix-socket" }, root, true);
  assert.deepEqual(offlineRead.replicaReadPrincipal, { personId: "person-edge", sessionExpiresAt: null });
  assert.equal(offlineRead.oidcPrincipal, undefined);

  const onlineWrite = await service.bind({ transportKind: "unix-socket" }, root, false);
  assert.equal(onlineWrite.oidcPrincipal, undefined);
  assert.equal(onlineWrite.replicaReadPrincipal, undefined);
  assert.ok(onlineWrite.sessionUnavailable, "online writes must fail closed with sessionUnavailable");

  // 2. Center 5xx outage: same fail-closed distinction for online write vs replicaOnly read.
  networkMode = "http_503";
  const onlineWrite503 = await service.bind({ transportKind: "unix-socket" }, root, false);
  assert.equal(onlineWrite503.oidcPrincipal, undefined);
  assert.ok(onlineWrite503.sessionUnavailable);
  const rejectedTokenWrite = service.bind({ transportKind: "unix-socket" }, root, false, "expired-edge-token");
  await assert.rejects(rejectedTokenWrite, { code: "human_confirmation_required" });

  // 3. Explicit revocation (invalid_grant): EVEN replicaRead=true is immediately denied and clears local store!
  networkMode = "revoked_400";
  const revokedReplica = await service.bind({ transportKind: "unix-socket" }, root, true);
  assert.equal(revokedReplica.replicaReadDenied, true);
  assert.equal(revokedReplica.replicaReadPrincipal, undefined);
  assert.equal(stored, undefined, "revoked session must be deleted immediately");
});

test("Evidence 4: CloudQueryAuthorizer hits instance-scoped JWKS + UMA cache with 0 repeat HTTP calls and enforces max/TTL isolation", async () => {
  const url = "https://identity.example.test",
    realm = "harness",
    issuer = `${url}/realms/${realm}`;
  const key = await makeSigningRealm(issuer, "cloud-kid-1");
  let now = Date.now();
  const requests: string[] = [];

  const mockFetch: typeof fetch = async (input) => {
    const target = String(input);
    requests.push(target);
    if (target.endsWith("/protocol/openid-connect/certs")) return Response.json({ keys: [key.jwk] });
    if (target.endsWith("/protocol/openid-connect/token")) return Response.json({ result: true });
    if (target.endsWith("/protocol/openid-connect/userinfo"))
      return Response.json({ sub: "sub-opaque", harness_person_id: "person-opaque" });
    throw new Error(`Unexpected request: ${target}`);
  };

  const authorizerA = createKeycloakCloudQueryAuthorizer(
    { url, realm, resourceServerClientId: "harness-center" },
    mockFetch,
    { cacheTtlMs: 30_000, maxCacheEntries: 16, now: () => now },
  );
  const authorizerB = createKeycloakCloudQueryAuthorizer(
    { url, realm, resourceServerClientId: "harness-center" },
    mockFetch,
    { cacheTtlMs: 30_000, maxCacheEntries: 16, now: () => now },
  );

  const nowSec = Math.floor(now / 1_000);
  const jwt = await key.signToken(
    {
      iss: issuer,
      aud: ["harness-center"],
      sub: "user-cloud",
      harness_person_id: "person-cloud",
    },
    { iatSeconds: nowSec - 1, expSeconds: nowSec + 300 },
  );

  // First query: 1 JWKS fetch + 1 UMA decision fetch (0 /userinfo calls!).
  const controller = new AbortController();
  const first = await authorizerA.authorizeRepositoryRead({ token: jwt, repoId: "repo-1", signal: controller.signal });
  assert.deepEqual(first, { outcome: "allowed", personId: "person-cloud" });
  assert.equal(requests.filter((u) => u.endsWith("/userinfo")).length, 0);
  assert.equal(requests.filter((u) => u.endsWith("/certs")).length, 1);
  assert.equal(requests.filter((u) => u.endsWith("/token")).length, 1);

  // 10 consecutive identical queries on authorizerA: ZERO additional HTTP requests!
  requests.length = 0;
  for (let index = 0; index < 10; index += 1) {
    const hit = await authorizerA.authorizeRepositoryRead({
      token: jwt,
      repoId: "repo-1",
      signal: new AbortController().signal,
    });
    assert.deepEqual(hit, { outcome: "allowed", personId: "person-cloud" });
  }
  assert.equal(requests.length, 0, "consecutive CloudQueryAuthorizer reads for same subject must make 0 HTTP calls");

  // Instance isolation: authorizerB does NOT share static global cache with authorizerA!
  const isolated = await authorizerB.authorizeRepositoryRead({
    token: jwt,
    repoId: "repo-1",
    signal: new AbortController().signal,
  });
  assert.deepEqual(isolated, { outcome: "allowed", personId: "person-cloud" });
  assert.equal(requests.length, 2, "separate CloudQueryAuthorizer instance must have isolated caches");

  // TTL expiry forces fresh UMA check on authorizerA while JWKS remains cached.
  requests.length = 0;
  now += 31_000;
  const afterTtl = await authorizerA.authorizeRepositoryRead({
    token: jwt,
    repoId: "repo-1",
    signal: new AbortController().signal,
  });
  assert.deepEqual(afterTtl, { outcome: "allowed", personId: "person-cloud" });
  assert.equal(requests.filter((u) => u.endsWith("/token")).length, 1);
  assert.equal(requests.filter((u) => u.endsWith("/certs")).length, 0);

  // Bounded cache unit check: max capacity strictly enforced under eviction.
  const cache = new BoundedTtlCache<string, number>({ max: 3, defaultTtlMs: 10_000 });
  for (let i = 0; i < 10; i += 1) cache.set(`k-${i}`, i, { now: 1_000 });
  assert.equal(cache.size, 3);
  assert.equal(cache.get("k-0", 1_000), undefined);
  assert.equal(cache.get("k-9", 1_000), 9);
});

test("restarted capability authority re-hydrates verified tokens for readPrincipal and verifyFleetHuman wraps transport faults", async () => {
  const now = Date.now();
  const signingSecret = "stable-center-secret-for-restart";
  const authorityA = new ExecutionCapabilityAuthority({ signingSecret });
  const principal: RuntimeExecutionPrincipal = {
    personId: "person-adopted",
    repoId: "repo-adopted",
    runtimeSessionId: "rt-adopted",
    dispatchId: "dispatch_adopted_1",
    taskId: null,
    executionId: null,
    role: "session",
    source: "local",
    expiresAt: new Date(now + 600_000).toISOString(),
  };
  const credential = await authorityA.issue({
    issuer: "https://idp.example/realms/harness",
    audience: "harness-center",
    principal,
    nowMs: now,
  });

  // Simulate daemon stop/start: brand-new authority instance with empty in-memory dispatch map.
  const authorityB = new ExecutionCapabilityAuthority({ signingSecret });
  assert.equal(authorityB.readPrincipal(principal.dispatchId, { nowMs: now }), undefined);
  const verified = await authorityB.verify({
    credential,
    issuer: "https://idp.example/realms/harness",
    audience: "harness-center",
    nowMs: now,
  });
  assert.deepEqual(verified.principal, principal);
  // After verification, readPrincipal immediately resolves without legacy Keycloak fallback.
  assert.deepEqual(authorityB.readPrincipal(principal.dispatchId, { nowMs: now }), principal);

  // Unreachable Keycloak during opaque token verification throws daemon_error (mapped to keycloak_unavailable).
  await assert.rejects(
    verifyFleetHuman({
      auth: {
        transportKind: "fleet-tls",
        humanAccessToken: "opaque-device-token",
        nodePrincipal: { nodeId: "node-offline", personId: "person-offline" },
      },
      url: "http://127.0.0.1:1",
      issuerUrl: "http://127.0.0.1:1",
      realm: "harness",
      clientId: "harness-center",
      clientSecret: "center-secret",
      adminAccessToken: "admin-token",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
      now,
    }),
    (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, "daemon_error");
      return true;
    },
  );
});

test("managed Keycloak listener issuer validates user tokens over loopback JWKS and survives worker serialization", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-listener-issuer-"));
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "rbac"), { recursive: true });
  const loopbackUrl = "http://127.0.0.1:62413",
    realm = "harness",
    loopbackIssuer = `${loopbackUrl}/realms/${realm}`,
    listenerIssuer = `https://10.211.55.2:18544/realms/${realm}`;
  writeFileSync(
    path.join(root, "rbac", "config.json"),
    JSON.stringify({
      schema: "harness-managed-rbac/v1",
      mode: "managed",
      url: loopbackUrl,
      realm,
      clientId: "harness-center",
      listener: {
        address: "10.211.55.2",
        hostname: "10.211.55.2",
        port: 18544,
        certificateFile: path.join(root, "rbac", "listener.pem"),
        certificateKeyFile: path.join(root, "rbac", "listener.key"),
      },
    }),
  );

  const signing = await makeSigningRealm(listenerIssuer, "kid-listener");
  const nowSec = Math.floor(Date.now() / 1_000);
  const listenerJwt = await signing.signToken({
    iss: listenerIssuer,
    aud: ["harness-center", "account"],
    sub: "user-zeyu",
    harness_person_id: "person_zeyu",
  });
  const loopbackJwt = await signing.signToken({
    iss: loopbackIssuer,
    aud: ["harness-center"],
    sub: "user-zeyu",
    harness_person_id: "person_zeyu",
  });
  const forgedIssuerJwt = await signing.signToken({
    iss: "https://evil.example/realms/harness",
    aud: ["harness-center"],
    sub: "user-zeyu",
    harness_person_id: "person_zeyu",
  });

  const fetchMock: typeof globalThis.fetch = async (input) => {
    const target = String(input);
    if (target === `${loopbackIssuer}/protocol/openid-connect/certs`) return Response.json({ keys: [signing.jwk] });
    throw new Error(`Unexpected fetch: ${target}`);
  };

  // Without listener issuer configured, listener-issued tokens fail closed on issuer mismatch.
  const withoutListenerIssuer = new KeycloakPolicyAdapter(
    { url: loopbackUrl, realm, resourceServerClientId: "harness-center" },
    fetchMock,
  );
  assert.equal(await withoutListenerIssuer.validateUserAccessToken(listenerJwt, "person_zeyu"), false);

  // With listener issuer configured, both listener-issued and loopback-issued tokens verify while forged issuers stay rejected.
  const withListenerIssuer = new KeycloakPolicyAdapter(
    { url: loopbackUrl, realm, resourceServerClientId: "harness-center", issuer: listenerIssuer },
    fetchMock,
  );
  assert.equal(await withListenerIssuer.validateUserAccessToken(listenerJwt, "person_zeyu"), true);
  assert.equal(await withListenerIssuer.validateUserAccessToken(loopbackJwt, "person_zeyu"), true);
  assert.equal(await withListenerIssuer.validateUserAccessToken(forgedIssuerJwt, "person_zeyu"), false);

  // End-to-end OidcSessionService.bind() propagates the configured listener issuer into both
  // oidcPrincipal.provider and serializable authority -> authoritySessionFor -> centerCredentialFor.
  const storedSession = {
    schema: "harness-oidc-session/v1" as const,
    issuer: listenerIssuer,
    accessToken: listenerJwt,
    refreshToken: "refresh-token",
    subject: "user-zeyu",
    personId: "person_zeyu",
    expiresAt: (nowSec + 300) * 1_000,
    accessTokenLifespanMs: 300_000,
    sessionExpiresAt: (nowSec + 3600) * 1_000,
    roles: ["owner"],
    loginTarget: "",
    authority: { url: loopbackIssuer, clientId: "harness-gui" },
  };
  const sessionStore: OidcSessionStorePort = {
    read: () => JSON.stringify(storedSession),
    write: () => {},
    clear: () => {},
  };
  const service = new OidcSessionService(
    root,
    makeHost(root, { url: loopbackUrl, realm, clientId: "harness-gui" }, loopbackIssuer),
    {
      fetch: fetchMock,
      sessionStore: () => sessionStore,
    },
  );
  t.after(() => service.close());

  const bound = await service.bind({ transportKind: "unix-socket" }, root);
  assert.ok(bound.oidcPrincipal);
  assert.equal(bound.oidcPrincipal.authority.issuer, listenerIssuer);
  assert.equal(await bound.oidcPrincipal.provider.validateUserAccessToken(listenerJwt, "person_zeyu"), true);

  const workerSession = authoritySessionFor({
    authority: bound.oidcPrincipal.authority,
    personId: bound.oidcPrincipal.personId,
    accessToken: bound.oidcPrincipal.accessToken,
  });
  const revivedConfig = centerCredentialFor(workerSession);
  assert.equal(revivedConfig.issuer, listenerIssuer);
  const workerProvider = new KeycloakPolicyAdapter(
    { ...revivedConfig, resourceServerClientId: "harness-center" },
    fetchMock,
  );
  assert.equal(await workerProvider.validateUserAccessToken(listenerJwt, "person_zeyu"), true);
  assert.equal(await workerProvider.validateUserAccessToken(forgedIssuerJwt, "person_zeyu"), false);
});

test("verifyFleetHuman propagates managed listener issuer into oidcPrincipal.provider and authority", async () => {
  const loopbackUrl = "http://127.0.0.1:62413";
  const listenerOrigin = "https://10.144.144.1:8444";
  const realm = "harness";
  const listenerIssuer = `${listenerOrigin}/realms/${realm}`;
  const loopbackIssuer = `${loopbackUrl}/realms/${realm}`;
  const signing = await makeSigningRealm(listenerIssuer, "kid-fleet-listener");
  const nowMs = Date.now();
  const fleetJwt = await signing.signToken({
    iss: listenerIssuer,
    aud: ["harness-center"],
    azp: "harness-node-edge-1",
    sub: "user-zeyu",
    harness_person_id: "person_zeyu",
  });
  const forgedJwt = await signing.signToken({
    iss: "https://evil.example/realms/harness",
    aud: ["harness-center"],
    azp: "harness-node-edge-1",
    sub: "user-zeyu",
    harness_person_id: "person_zeyu",
  });

  const fetchMock: typeof globalThis.fetch = async (input) => {
    const target = String(input);
    if (target === `${loopbackIssuer}/protocol/openid-connect/certs`) return Response.json({ keys: [signing.jwk] });
    if (target === `${loopbackUrl}/admin/realms/${realm}/users/user-zeyu`) {
      return Response.json({
        enabled: true,
        attributes: { harness_person_id: ["person_zeyu"] },
      });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };

  const runtime = new KeycloakAuthorityRuntime();
  const bound = await verifyFleetHuman({
    auth: {
      transportKind: "fleet-tls",
      humanAccessToken: fleetJwt,
      nodePrincipal: { nodeId: "edge-1", personId: "person_zeyu" },
    },
    url: loopbackUrl,
    issuerUrl: listenerOrigin,
    realm,
    clientId: "harness-center",
    adminAccessToken: "admin-token",
    fetch: fetchMock,
    now: nowMs,
    jwksVerifier: runtime.jwks,
    runtime,
  });

  assert.ok(bound.oidcPrincipal);
  assert.equal(bound.oidcPrincipal.authority.issuer, listenerIssuer);
  assert.equal(await bound.oidcPrincipal.provider.validateUserAccessToken(fleetJwt, "person_zeyu"), true);
  assert.equal(await bound.oidcPrincipal.provider.validateUserAccessToken(forgedJwt, "person_zeyu"), false);

  const workerSession = authoritySessionFor({
    authority: bound.oidcPrincipal.authority,
    personId: bound.oidcPrincipal.personId,
    accessToken: bound.oidcPrincipal.accessToken,
  });
  const revivedConfig = centerCredentialFor(workerSession);
  assert.equal(revivedConfig.issuer, listenerIssuer);
  const workerProvider = new KeycloakPolicyAdapter(
    { ...revivedConfig, resourceServerClientId: "harness-center" },
    fetchMock,
  );
  assert.equal(await workerProvider.validateUserAccessToken(fleetJwt, "person_zeyu"), true);
  assert.equal(await workerProvider.validateUserAccessToken(forgedJwt, "person_zeyu"), false);
});

test("post-restart readExecutionPrincipal admits verified hostSettlement fallback while failing closed on revocations, inactive/transferred nodes, legacy disabled clients, and worker calls", async () => {
  const now = Date.now();
  const nodeId = "edge-restart-cap";
  const personId = "person-restart-cap";
  const dispatchId = "dispatch_restart_cap_1";
  const fallbackPrincipal: RuntimeExecutionPrincipal = {
    personId,
    repoId: "repo-restart-cap",
    runtimeSessionId: "runtime_restart_cap_1",
    dispatchId,
    taskId: "task_restart_cap_1",
    executionId: "exe_restart_cap_1",
    role: "implementation",
    source: { kind: "node", nodeId },
    expiresAt: new Date(now - 60_000).toISOString(),
  };

  let nodeRecord: {
    readonly nodeId: string;
    readonly personId: string;
    readonly state: string;
    readonly revocation: "complete" | "pending";
  } | null = {
    nodeId,
    personId,
    state: "active",
    revocation: "complete",
  };
  let legacyClients: Record<string, unknown>[] = [];
  let clientSeq = 0;
  let duringNodeRead: (() => void) | undefined;

  const fetchMock: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname.endsWith("/admin/realms/harness/clients")) {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const cid = String(body.clientId ?? "");
        if (legacyClients.some((entry) => entry.clientId === cid)) {
          return Response.json({ errorMessage: `Client ${cid} already exists` }, { status: 409 });
        }
        const created = { id: `client-${++clientSeq}`, ...body };
        legacyClients.push(created);
        return new Response(null, { status: 201, headers: { location: `${url.origin}${url.pathname}/${created.id}` } });
      }
      const clientId = url.searchParams.get("clientId") ?? "";
      const search = url.searchParams.get("search") === "true";
      if (clientId.startsWith("harness-execution-")) {
        const matched = legacyClients.filter((entry) =>
          search ? String(entry.clientId ?? "").startsWith(clientId) : entry.clientId === clientId,
        );
        return Response.json(matched);
      }
      if (clientId === `harness-node-${nodeId}`) {
        duringNodeRead?.();
        if (!nodeRecord) return Response.json([]);
        return Response.json([
          {
            id: "node-client-1",
            clientId,
            enabled: nodeRecord.state === "active",
            attributes: {
              harness_person_id: nodeRecord.personId,
              harness_device: JSON.stringify({
                nodeId: nodeRecord.nodeId,
                personId: nodeRecord.personId,
                systemName: nodeRecord.nodeId,
                displayName: nodeRecord.nodeId,
                platform: "test",
                registeredAt: "2026-10-10T00:00:00Z",
                state: nodeRecord.state,
                revision: 1,
                revocation: nodeRecord.revocation,
              }),
            },
          },
        ]);
      }
    }
    const clientMatch = /\/admin\/realms\/harness\/clients\/([^/]+)$/u.exec(url.pathname);
    if (clientMatch) {
      const targetId = decodeURIComponent(clientMatch[1]!);
      const index = legacyClients.findIndex((entry) => entry.id === targetId);
      if (method === "PUT" && index !== -1) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        legacyClients[index] = { ...legacyClients[index], ...body };
        return new Response(null, { status: 204 });
      }
      if (method === "DELETE" && index !== -1) {
        legacyClients.splice(index, 1);
        return new Response(null, { status: 204 });
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${url.toString()}`);
  };

  const makeRestartedAdapter = () => {
    const runtime = new KeycloakAuthorityRuntime();
    const adapter = new KeycloakPolicyAdapter(
      { url: "https://idp.example", realm: "harness", resourceServerClientId: "harness-center" },
      fetchMock,
      undefined,
      runtime,
    );
    return { runtime, adapter };
  };

  for (const revoke of [
    (rt: KeycloakAuthorityRuntime) => rt.revokePerson(personId, now),
    (rt: KeycloakAuthorityRuntime) => rt.revokeNode(nodeId, now),
    (rt: KeycloakAuthorityRuntime) => rt.executionCapabilities.revokeDispatch(dispatchId, now),
    (rt: KeycloakAuthorityRuntime) => rt.revocations.bumpPolicyEpoch(),
  ]) {
    const { runtime, adapter } = makeRestartedAdapter();
    const principal = { ...fallbackPrincipal, expiresAt: new Date(now + 60_000).toISOString() };
    await adapter.issueExecutionCredential("admin-token", principal);
    const read = () => adapter.readExecutionPrincipal("admin-token", dispatchId, { hostSettlement: true, nowMs: now });
    await read();
    revoke(runtime);
    await assert.rejects(read(), { code: "execution_credential_rejected", executionRejectionReason: "revoked" });
  }

  const racing = makeRestartedAdapter();
  await racing.adapter.issueExecutionCredential("admin-token", {
    ...fallbackPrincipal,
    expiresAt: new Date(now + 60_000).toISOString(),
  });
  duringNodeRead = () => racing.runtime.revokeNode(nodeId, now);
  await assert.rejects(
    racing.adapter.readExecutionPrincipal("admin-token", dispatchId, { hostSettlement: true, nowMs: now }),
    {
      code: "execution_credential_rejected",
      executionRejectionReason: "revoked",
    },
  );
  assert.equal(racing.runtime.jwks.getCachedNodeStatus("https://idp.example", "harness", nodeId, now), undefined);
  duringNodeRead = undefined;

  // 1. Direct ExecutionCapabilityAuthority.readPrincipal must reject revoked dispatch even on cache miss (!entry).
  const { runtime: rtRevoked, adapter: adapterRevoked } = makeRestartedAdapter();
  rtRevoked.executionCapabilities.revokeDispatch(dispatchId, now);
  assert.throws(() => rtRevoked.executionCapabilities.readPrincipal(dispatchId, { hostSettlement: true, nowMs: now }), {
    code: "execution_credential_rejected",
  });

  // 2. Worker-bearing read (hostSettlement: false / omitted) still rejects after center restart even if fallback is passed.
  const { adapter: freshAdapter } = makeRestartedAdapter();
  await assert.rejects(
    freshAdapter.readExecutionPrincipal("admin-token", dispatchId, {
      hostSettlement: false,
      hostSettlementFallback: fallbackPrincipal,
      nowMs: now,
    }),
    { code: "execution_credential_rejected" },
  );

  // 3. hostSettlement: true WITHOUT an admitted fallback (unknown/unadmitted dispatchId) still fails closed.
  await assert.rejects(
    freshAdapter.readExecutionPrincipal("admin-token", dispatchId, { hostSettlement: true, nowMs: now }),
    { code: "execution_credential_rejected" },
  );

  // 4. hostSettlement: true WITH valid admitted fallback and active owned node SUCCEEDS after restart.
  const settled = await freshAdapter.readExecutionPrincipal("admin-token", dispatchId, {
    hostSettlement: true,
    hostSettlementFallback: fallbackPrincipal,
    nowMs: now,
  });
  assert.deepEqual(settled, fallbackPrincipal);

  // 5. Explicit dispatch revocation persists across an actual center restart (brand-new KeycloakAuthorityRuntime)
  // and survives expired-client GC sweeps, while preserving role diagnostics.
  const preRestartRevokedDispatchId = "dispatch_revoked_before_restart_1";
  const preRestartRevokedFallback: RuntimeExecutionPrincipal = {
    ...fallbackPrincipal,
    dispatchId: preRestartRevokedDispatchId,
    runtimeSessionId: "runtime_revoked_before_restart_1",
    role: "reviewer",
  };
  const { adapter: preRestartAdapter } = makeRestartedAdapter();
  await preRestartAdapter.issueExecutionCredential("admin-token", {
    ...preRestartRevokedFallback,
    expiresAt: new Date(now + 60_000).toISOString(),
  });
  await preRestartAdapter.revokeExecutionCredential("admin-token", preRestartRevokedDispatchId, { nowMs: now });
  // Idempotent second revocation succeeds cleanly without duplicate client error.
  await preRestartAdapter.revokeExecutionCredential("admin-token", preRestartRevokedDispatchId, { nowMs: now });
  // Brand-new post-restart adapter with empty in-memory RevocationEpochTracker MUST reject hostSettlement.
  const { adapter: postRestartAfterRevoke } = makeRestartedAdapter();
  const gcReceipt = await postRestartAfterRevoke.pruneExpiredExecutionClients("admin-token", {
    nowMs: now + 30 * 24 * 60 * 60_000,
  });
  assert.equal(gcReceipt.deleted, 0, "revocation tombstone must never be pruned by expired-client GC");
  await assert.rejects(
    postRestartAfterRevoke.readExecutionPrincipal("admin-token", preRestartRevokedDispatchId, {
      hostSettlement: true,
      hostSettlementFallback: preRestartRevokedFallback,
      nowMs: now,
    }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal((err as { code?: unknown }).code, "execution_credential_rejected");
      assert.equal((err as { executionRejectionReason?: unknown }).executionRejectionReason, "revoked");
      assert.equal((err as { executionRejectionRole?: unknown }).executionRejectionRole, "reviewer");
      return true;
    },
  );
  // Same-runtime watermark revocation also fails closed on hostSettlement: true.
  await assert.rejects(
    adapterRevoked.readExecutionPrincipal("admin-token", dispatchId, {
      hostSettlement: true,
      hostSettlementFallback: fallbackPrincipal,
      nowMs: now,
    }),
    { code: "execution_credential_rejected" },
  );

  // 6. Revoked person watermark fails closed on hostSettlement: true.
  const { runtime: rtPersonRevoked, adapter: adapterPersonRevoked } = makeRestartedAdapter();
  rtPersonRevoked.revokePerson(personId, now);
  await assert.rejects(
    adapterPersonRevoked.readExecutionPrincipal("admin-token", dispatchId, {
      hostSettlement: true,
      hostSettlementFallback: fallbackPrincipal,
      nowMs: now,
    }),
    { code: "execution_credential_rejected" },
  );

  // 7. Revoked node watermark fails closed on hostSettlement: true.
  const { runtime: rtNodeRevoked, adapter: adapterNodeRevoked } = makeRestartedAdapter();
  rtNodeRevoked.revokeNode(nodeId, now);
  await assert.rejects(
    adapterNodeRevoked.readExecutionPrincipal("admin-token", dispatchId, {
      hostSettlement: true,
      hostSettlementFallback: fallbackPrincipal,
      nowMs: now,
    }),
    { code: "execution_credential_rejected" },
  );

  // 8. Disabled legacy Keycloak client (explicitly revoked) never falls back to hostSettlementFallback.
  legacyClients = [{ id: "legacy-1", clientId: `harness-execution-${dispatchId}`, enabled: false }];
  await assert.rejects(
    freshAdapter.readExecutionPrincipal("admin-token", dispatchId, {
      hostSettlement: true,
      hostSettlementFallback: fallbackPrincipal,
      nowMs: now,
    }),
    { code: "execution_credential_rejected" },
  );
  legacyClients = [];

  // 9. Transferred node ownership fails closed on hostSettlement: true.
  nodeRecord = { nodeId, personId: "person-other", state: "active", revocation: "complete" };
  await assert.rejects(
    freshAdapter.readExecutionPrincipal("admin-token", dispatchId, {
      hostSettlement: true,
      hostSettlementFallback: fallbackPrincipal,
      nowMs: now,
    }),
    { code: "execution_credential_rejected" },
  );

  // 10. Inactive node or incomplete revocation fails closed on hostSettlement: true.
  nodeRecord = { nodeId, personId, state: "disabled", revocation: "complete" };
  await assert.rejects(
    freshAdapter.readExecutionPrincipal("admin-token", dispatchId, {
      hostSettlement: true,
      hostSettlementFallback: fallbackPrincipal,
      nowMs: now,
    }),
    { code: "execution_credential_rejected" },
  );
  nodeRecord = { nodeId, personId, state: "active", revocation: "pending" };
  await assert.rejects(
    freshAdapter.readExecutionPrincipal("admin-token", dispatchId, {
      hostSettlement: true,
      hostSettlementFallback: fallbackPrincipal,
      nowMs: now,
    }),
    { code: "execution_credential_rejected" },
  );
});
