// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { binding as bindDaemonPrincipal, localSystemBinding } from "../src/daemon-host/daemon-host-binding.ts";
import { evaluateFleetAction } from "../src/daemon-host/host-action-authorization.ts";
import { evaluateRepoCellAction } from "../src/daemon-host/repo-cell-authorization.ts";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { fatalCellError } from "../src/daemon-host/repo-cell-errors.ts";
import { causeClassOf } from "../src/daemon-host/repo-cell-lock.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { serializableRepoCellBinding } from "../src/daemon-host/repo-writer-protocol.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";

test("a retained user-device binding uses its current session after token rotation", async (t) => {
  let currentToken = "token-A",
    centerCalls = 0;
  const requests: { readonly route: string; readonly bearer: string | null }[] = [],
    fetchPort: typeof fetch = async (input, init) => {
      const url = new URL(String(input)),
        route = `${url.pathname.replace("/admin/realms/harness", "")}${url.search}`,
        bearer = new Headers(init?.headers).get("authorization");
      requests.push({ route, bearer });
      if (bearer !== `Bearer ${currentToken}`) return new Response(null, { status: 401 });
      assert.equal(route, "/realms/harness/protocol/openid-connect/token");
      assert.equal(init?.method, "POST");
      assert.equal((init?.body as URLSearchParams).get("grant_type"), "urn:ietf:params:oauth:grant-type:uma-ticket");
      return Response.json({ result: true });
    },
    auth: DaemonAuthenticationContext = {
      transportKind: "fleet-tls",
      nodePrincipal: { nodeId: "node-rotation", personId: "person_rotation" },
      oidcPrincipal: {
        provider: new KeycloakPolicyAdapter(
          { url: "https://keycloak.invalid", realm: "harness", resourceServerClientId: "harness-center" },
          fetchPort,
        ),
        personId: "person_rotation",
        subject: "user-rotation",
        expiresAt: Date.now() + 60_000,
        accessToken: currentToken,
        authority: { url: "https://keycloak.invalid", realm: "harness", clientId: "harness-center" },
      },
      localSessionAccessToken: async () => {
        centerCalls += 1;
        return currentToken;
      },
    },
    evaluate = (binding: RepoCellBinding) =>
      evaluateRepoCellAction({
        action: { kind: "task-create", title: "Token rotation" },
        binding,
        actionId: "op-rotation",
        repoId: "repo-rotation",
        revision: 1,
        now: "2026-10-09T00:00:00.000Z",
        fetchPort,
      }),
    retained = {
      ...(await bindDaemonPrincipal("/unused", auth)),
      retainAuthorization: () => () => undefined,
    };

  assert.equal(typeof retained.identityAuthorization?.session?.currentAccessToken, "function");
  assert.equal("retainAuthorization" in structuredClone(serializableRepoCellBinding(retained)), false);
  assert.deepEqual(serializableRepoCellBinding(retained).identityAuthorization, {
    session: {
      personId: "person_rotation",
      accessToken: "token-A",
      url: "https://keycloak.invalid",
      realm: "harness",
      clientId: "harness-center",
      currentAccessToken: true,
    },
  });

  await t.test("the same action allows A before rotation and a fresh binding allows B after rotation", async () => {
    assert.equal((await evaluate(retained)).outcome, "allowed");
    currentToken = "token-B";
    const fresh = await bindDaemonPrincipal("/unused", auth);
    assert.equal((await evaluate(fresh)).outcome, "allowed");
    assert.equal(centerCalls, 2);
    assert.deepEqual(
      requests.map(({ bearer }) => bearer),
      ["Bearer token-A", "Bearer token-B"],
    );
  });

  await t.test("the retained binding must also authorize with B", async () => {
    requests.length = 0;
    await assert.doesNotReject(async () => {
      try {
        assert.equal((await evaluate(retained)).outcome, "allowed");
      } catch (error) {
        t.diagnostic(
          JSON.stringify({
            action: "task-create",
            centerBinding: typeof retained.identityAuthorization?.center,
            current: currentToken,
            centerCalls,
            requests,
            fatal: fatalCellError(error),
            causeClass: causeClassOf(error),
          }),
        );
        throw error;
      }
    }, "a long-lived binding must consult its current user session at authorization time");
  });

  await t.test("center authority cannot replace a missing or mismatched user session", async () => {
    let borrowed = 0;
    const center = async () => {
      borrowed += 1;
      throw new Error("must not borrow center authority");
    };
    assert.equal((await evaluate({ ...retained, identityAuthorization: { center } })).outcome, "denied");
    assert.equal(
      (
        await evaluate({
          ...retained,
          identityAuthorization: {
            center,
            session: { ...retained.identityAuthorization!.session!, personId: "another-person" },
          },
        })
      ).outcome,
      "denied",
    );
    assert.equal(
      (
        await evaluateFleetAction({
          kind: "daemon-repo-register",
          binding: { ...retained, identityAuthorization: { center } },
          actionId: "host-no-session",
          evaluatedAtCut: "test",
          fetchPort,
        })
      ).outcome,
      "denied",
    );
    assert.equal(borrowed, 0);
  });

  await t.test("an Admin 401 is coded, non-fatal, and not a data-shape failure", async () => {
    let rejection: unknown;
    try {
      await new KeycloakPolicyAdapter(
        { url: "https://keycloak.invalid", realm: "harness", resourceServerClientId: "harness-center" },
        async () => new Response(null, { status: 401 }),
      ).findUserId("infrastructure-token", "person_rotation");
    } catch (error) {
      rejection = error;
    }
    assert.ok(rejection instanceof Error);
    assert.equal((rejection as Error & { readonly code?: string }).code, "keycloak_admin_rejected");
    assert.equal(fatalCellError(rejection), false);
    assert.equal(causeClassOf(rejection), "infrastructure");
  });
});

test("a local socket owner requires a user session for repository work", async () => {
  const ownerUid = process.getuid?.() ?? 0,
    auth: DaemonAuthenticationContext = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid, source: "unix-socket-filesystem-owner-boundary" },
    },
    local = localSystemBinding("/unused"),
    repoDecision = await evaluateRepoCellAction({
      action: { kind: "task-create", taskId: "task-local", title: "Local" },
      binding: local,
      actionId: "local-task-create",
      repoId: "repo-local",
      revision: 1,
      now: "2026-10-11T00:00:00.000Z",
    }),
    hostDecision = await evaluateFleetAction({
      kind: "rbac-bootstrap",
      binding: local,
      actionId: "local-control",
      evaluatedAtCut: "daemon-control:current",
    });

  assert.equal(local.actor.principal.personId, `local-user-${ownerUid}`);
  assert.equal(local.daemonSocketOwner, true);
  assert.equal(local.identityAuthorization, undefined);
  assert.equal(repoDecision.outcome, "denied");
  assert.deepEqual(repoDecision.bindingsUsed, []);
  // dec_F01770FD0DCF72683B7C4C7A47/CH5 and the owner ruling: socket ownership is not a user session.
  await assert.rejects(bindDaemonPrincipal("/unused", auth), { code: "authentication_required" });
  assert.equal(hostDecision.outcome, "allowed");
  assert.equal(hostDecision.policyRef, "daemon-socket-owner@1");
  // dec_F01770FD0DCF72683B7C4C7A47/CH5 does not replace the one-time host bootstrap boundary.
  assert.equal(
    (
      await evaluateFleetAction({
        kind: "daemon-control-request",
        binding: local,
        actionId: "local-canonical-control",
        evaluatedAtCut: "daemon-control:current",
      })
    ).outcome,
    "denied",
  );
  await assert.rejects(
    bindDaemonPrincipal("/unused", {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid, source: "unix-socket-filesystem-owner-boundary" },
      authorizationCenter: async () => {
        throw new Error("no principal may borrow center authority");
      },
    }),
    { code: "authentication_required" },
  );
  await assert.rejects(
    bindDaemonPrincipal("/unused", {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: ownerUid + 1, source: "unix-socket-filesystem-owner-boundary" },
    }),
    { code: "authentication_required" },
  );
  await assert.rejects(
    bindDaemonPrincipal("/unused", {
      transportKind: "fleet-tls",
      nodePrincipal: { nodeId: "node-no-session", personId: "person-owner" },
      authorizationCenter: async () => {
        throw new Error("fleet transport must not borrow center authorization");
      },
    }),
    { code: "authentication_required" },
  );
});
