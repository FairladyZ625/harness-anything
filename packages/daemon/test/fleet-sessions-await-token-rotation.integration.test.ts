// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createIdentitySession } from "../src/daemon-host/identity-session.ts";
import { resolveBoundAccessToken } from "../src/daemon-host/daemon-host-binding.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { daemonOidcCenterSelections as oidcCenterSelections } from "../src/daemon-host/authorization-provider.ts";
import { consumeKnownError } from "@harness-anything/kernel";
import type { OidcLoginAuthority, OidcSessionStorePort } from "@harness-anything/kernel";
import { initRepo } from "./fleet-runtime-recovery.fixtures.ts";
import { fleetFixture, replicaQuota } from "./fleet-tls-session.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";

function memorySessionStore(initial: Record<string, unknown> | undefined): OidcSessionStorePort & {
  readJson: () => Record<string, unknown> | undefined;
} {
  let raw = initial ? JSON.stringify(initial) : undefined;
  return {
    read: () => raw,
    write: (value: string) => {
      raw = value;
    },
    delete: () => {
      raw = undefined;
    },
    retireBootstrap: () => {},
    readJson: () => (raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined),
  };
}

test(
  "sessions.await silently refreshes rotated/expired access tokens across parallel waiters and fails closed on invalid refresh token",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const { nodeId, repoId } = fixture.subject,
      issuer = "https://keycloak.example.test/realms/harness",
      authority: OidcLoginAuthority = {
        url: "https://keycloak.example.test",
        realm: "harness",
        clientId: `harness-node-${nodeId}`,
      },
      edgeWorkspace = path.join(fixture.root, "edge-await-refresh"),
      viewRoot = path.join(fixture.root, "edge-await-view"),
      edgeUserRoot = path.join(fixture.root, "edge-await-user");
    mkdirSync(path.join(edgeWorkspace, "harness"), { recursive: true });
    initRepo(edgeWorkspace);
    mkdirSync(edgeUserRoot, { recursive: true });
    writeFileSync(
      path.join(edgeWorkspace, "harness", "harness.yaml"),
      "schema: harness-anything/v1\nname: edge-await-refresh\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    registerDaemonRepo({
      canonicalRoot: edgeWorkspace,
      repoId,
      userRoot: edgeUserRoot,
      mode: "remote-edge",
      createConvenienceLinks: false,
    });

    // Edge OIDC session service starts with token-v1 whose local expiresAt is still far in the future
    // (simulating Keycloak rotation or clock skew before local renewalMarginMs).
    let nowMs = 1_000_000;
    let refreshMode: "ok" | "invalid_grant" = "ok";
    let refreshGrants = 0;
    let mintedToken = "token-v2";
    const store = memorySessionStore({
      schema: "harness-oidc-session/v3",
      issuer,
      accessToken: "token-v1",
      refreshToken: "refresh-v1",
      subject: "subject-owner",
      personId: "person-owner",
      expiresAt: nowMs + 600_000,
      accessTokenLifespanMs: 300_000,
      sessionExpiresAt: null,
      roles: [],
      loginTarget: edgeWorkspace,
      authority,
    });
    const edgeOidc = createIdentitySession(edgeUserRoot, {
      now: () => nowMs,
      sessionStore: () => store,
      fetch: async () => {
        refreshGrants += 1;
        if (refreshMode === "invalid_grant") return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({
          access_token: `${mintedToken}.${Buffer.from(JSON.stringify({ iss: issuer })).toString("base64url")}.sig`,
          refresh_token: `refresh-${refreshGrants + 1}`,
          expires_in: 300,
          refresh_expires_in: 0,
          scope: "openid profile email offline_access",
        });
      },
    });
    // Seed center discovery cache for edgeWorkspace so OidcSessionService does not hit network discovery.
    oidcCenterSelections(edgeUserRoot).write(edgeWorkspace, { issuer, authority });

    // Center verifies human access tokens against an active-token map controlled by this test.
    const activeTokens = new Map<string, { expiresAt: number }>();
    // token-v1 is already rotated/rejected at the center (expired on center side)!
    const center = await fixture.hold(
      listenFleetTls({
        host: {
          ...fixture.host,
          awaitRuntimeSessions: async (_repoId, payload, auth) => {
            if (auth.oidcPrincipal && auth.oidcPrincipal.expiresAt <= nowMs) {
              throw Object.assign(new Error("Fleet ingress requires an active personal user session."), {
                code: "authentication_required",
              });
            }
            const ids = (payload.runtimeSessionIds as readonly string[] | undefined) ?? [];
            const id = ids[0] ?? "sess-1";
            // Simulate waiting until a background settlement flips token-v2 -> settled, or
            // mid-wait expiry on token-v2 requiring rotation to token-v3.
            if (id === "sess-mid-wait" && auth.oidcPrincipal?.accessToken.startsWith("token-v2.")) {
              // Simulate token-v2 expiring while parked on the center, then waking up.
              nowMs += 400_000;
              activeTokens.delete(auth.oidcPrincipal.accessToken);
              activeTokens.set(`token-v3.${Buffer.from(JSON.stringify({ iss: issuer })).toString("base64url")}.sig`, {
                expiresAt: nowMs + 300_000,
              });
              mintedToken = "token-v3";
              throw Object.assign(new Error("Fleet ingress requires an active personal user session."), {
                code: "authentication_required",
              });
            }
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
                  resultText: "done",
                },
              ],
              inFlight: [],
              unavailable: [],
              summary: "done",
              exitCode: 0,
            };
          },
        },
        stateRoot: fixture.stateRoot,
        ...fixture.writerOptions,
        key: fixture.key,
        cert: fixture.cert,
        replicaDiskQuotaBytes: replicaQuota,
        authenticate: async (candidateNodeId, credential) =>
          candidateNodeId === nodeId && credential === "machine-secret",
        nodeOwner: async () => "person-owner",
        verifyHuman: async (auth) => {
          const token = auth.humanAccessToken;
          const record = token ? activeTokens.get(token) : undefined;
          if (!token || !record || record.expiresAt <= nowMs) {
            throw Object.assign(
              new Error("The command requires an active personal Keycloak access token issued for this center."),
              { code: "human_confirmation_required" },
            );
          }
          return {
            ...auth,
            oidcPrincipal: {
              provider: {} as never,
              personId: "person-owner",
              subject: "subject-owner",
              azp: authority.clientId,
              scopes: ["openid", "profile", "email", "offline_access"],
              expiresAt: record.expiresAt,
              accessToken: token,
              authority,
            },
          };
        },
      }),
    );

    activeTokens.set(`device-token-${nodeId}`, { expiresAt: nowMs + 600_000 });
    await catchUpReplica({
      readAccessToken: async () => `device-token-${nodeId}`,
      port: center.port,
      ca: fixture.cert,
      nodeId,
      credential: "machine-secret",
      repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });

    const v2Full = `token-v2.${Buffer.from(JSON.stringify({ iss: issuer })).toString("base64url")}.sig`;
    activeTokens.set(v2Full, { expiresAt: nowMs + 300_000 });

    const runtime = openFleetEdgeRuntime({
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId,
        credential: "machine-secret",
        repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot: edgeWorkspace,
      }),
      readBinding: async () => {
        const bound = await edgeOidc.bind({ transportKind: "unix-socket" }, edgeWorkspace, true);
        if (bound.replicaReadDenied) {
          throw Object.assign(new Error("The current session does not authorize this replica read."), {
            code: "authorization_denied",
          });
        }
        return {
          actor: { principal: { personId: "person-owner" }, executor: null },
          source: { kind: "node", nodeId },
          identityAuthorization: {
            session: {
              provider: {} as never,
              personId: "person-owner",
              accessToken: bound.oidcPrincipal?.accessToken ?? "token-v1",
              ...authority,
            },
          },
        };
      },
      readAccessToken: async (request, rejectedAccessToken) =>
        resolveBoundAccessToken(
          await edgeOidc.bind({ transportKind: "unix-socket" }, request.workspaceRoot, false, rejectedAccessToken),
        ),
      controlBinding: async () => ({
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: { kind: "node", nodeId },
      }),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: edgeUserRoot,
        daemonId: "edge-await",
        endpoint: path.join(fixture.root, "edge-await.sock"),
      },
      ports: {
        runtimeInstances: () => [],
        prepareRuntimeLaunch: async () => {
          throw new Error("unused");
        },
        prepareDaemonGitEnvironment: async () => null,
      },
    });
    fixture.track(() => runtime.close());

    // Ensure center discovery selection cache is populated so OidcSessionService binds offline.
    assert.ok(oidcCenterSelections(edgeUserRoot).read(edgeWorkspace));

    // 1. Positive control A: 3 parallel sessions.await hit rotated token-v1 at the same instant,
    //    deduplicate to 1 refresh grant (token-v1 -> token-v2), reconnect, and all 3 settle cleanly.
    const parallel = await Promise.all([
      runtime.run("repo.agentRuntime.sessions.await", { runtimeSessionIds: ["sess-a"], mode: "any" }),
      runtime.run("repo.agentRuntime.sessions.await", { runtimeSessionIds: ["sess-b"], mode: "any" }),
      runtime.run("repo.agentRuntime.sessions.await", { runtimeSessionIds: ["sess-c"], mode: "any" }),
    ]);
    assert.equal(refreshGrants, 1, "3 parallel sessions.await calls must share 1 refresh grant");
    for (const receipt of parallel) assert.equal(receipt.outcome, "succeeded", JSON.stringify(receipt));

    // 2. Positive control B: token-v2 expires mid-wait while parked on center (center throws
    //    authentication_required on wake) -> edge refreshes token-v2 -> token-v3 and completes.
    const midWait = await runtime.run("repo.agentRuntime.sessions.await", {
      runtimeSessionIds: ["sess-mid-wait"],
      mode: "any",
    });
    assert.equal(midWait.outcome, "succeeded", JSON.stringify(midWait));
    assert.equal(refreshGrants, 2);

    // 3. Negative control: token-v3 is revoked on center AND refresh_token is invalid_grant ->
    //    must attempt refresh once and immediately return human_confirmation_required without looping.
    activeTokens.clear();
    refreshMode = "invalid_grant";
    const beforeNegative = refreshGrants;
    await assert.rejects(
      runtime
        .run("repo.agentRuntime.sessions.await", { runtimeSessionIds: ["sess-dead"], mode: "any" })
        .catch((error: unknown) => {
          consumeKnownError(error);
          throw error;
        }),
      { code: "human_confirmation_required" },
    );
    assert.equal(
      refreshGrants - beforeNegative,
      1,
      "invalid_grant must stop after 1 bounded refresh attempt instead of looping",
    );
    assert.equal(store.readJson(), undefined, "revoked session must be cleared from disk");
  },
);
