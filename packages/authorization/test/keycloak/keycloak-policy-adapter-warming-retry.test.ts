// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { KeycloakPolicyAdapter } from "../../src/keycloak/keycloak-policy-adapter.ts";

test("KeycloakPolicyAdapter retries idempotent lookup and policy evaluation on transient warming errors", async () => {
  let userCalls = 0,
    evalCalls = 0;
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/clients?clientId=")) {
      return new Response(JSON.stringify([{ id: "client-uuid", clientId: "harness-center" }]), { status: 200 });
    }
    if (url.includes("/users?q=")) {
      userCalls += 1;
      if (userCalls === 1) {
        const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:62413"), { code: "ECONNREFUSED" });
        throw Object.assign(new TypeError("fetch failed"), { cause });
      }
      return new Response(JSON.stringify([{ id: "user-uuid", username: "zeyu" }]), { status: 200 });
    }
    if (url.includes("/authz/resource-server/resource")) {
      return new Response(JSON.stringify([{ _id: "res-uuid", name: "lab-next" }]), { status: 200 });
    }
    if (url.endsWith("/authz/resource-server/policy/evaluate")) {
      evalCalls += 1;
      if (evalCalls === 1) return new Response("Bad Gateway", { status: 502 });
      return new Response(JSON.stringify({ status: "PERMIT", results: [{ status: "PERMIT" }] }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const adapter = new KeycloakPolicyAdapter(
    {
      url: "http://127.0.0.1:62413",
      realm: "harness",
      resourceServerClientId: "harness-center",
    },
    fakeFetch,
  );
  const decision = await adapter.authorizePerson({
    adminAccessToken: "admin-token",
    personId: "person_zeyu",
    action: "access-manage",
    resource: { kind: "repository", repoId: "lab-next" },
  });
  assert.equal(decision.outcome, "allowed");
  assert.equal(userCalls, 2, "GET /users must retry once after transient ECONNREFUSED");
  assert.equal(evalCalls, 2, "POST policy/evaluate must retry once after HTTP 502");
});

test("KeycloakPolicyAdapter fails closed immediately on HTTP 403, HTTP 503, AbortError timeouts, TLS certificate errors, and non-idempotent writes without retrying", async () => {
  let abortCalls = 0;
  const abortAdapter = new KeycloakPolicyAdapter(
    {
      url: "http://127.0.0.1:62413",
      realm: "harness",
      resourceServerClientId: "harness-center",
    },
    async () => {
      abortCalls += 1;
      throw new DOMException("The operation was aborted", "AbortError");
    },
  );
  await assert.rejects(
    abortAdapter.findUserId("admin-token", "person_zeyu"),
    (error: unknown) => (error as { code?: unknown })?.code === "daemon_error",
  );
  assert.equal(abortCalls, 1, "AbortError (including the 10s write-queue timeout) must never retry");

  let tlsCalls = 0;
  const tlsFailFetch: typeof fetch = async () => {
    tlsCalls += 1;
    const cause = Object.assign(new Error("unable to verify the first certificate"), {
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    });
    throw Object.assign(new TypeError("fetch failed"), { cause });
  };
  const tlsAdapter = new KeycloakPolicyAdapter(
    {
      url: "https://127.0.0.1:62413",
      realm: "harness",
      resourceServerClientId: "harness-center",
    },
    tlsFailFetch,
  );
  await assert.rejects(
    tlsAdapter.findUserId("admin-token", "person_zeyu"),
    (error: unknown) => (error as { code?: unknown })?.code === "keycloak_tls_certificate_error",
  );
  assert.equal(tlsCalls, 1, "TLS certificate error must never retry");

  let forbiddenCalls = 0;
  const forbiddenAdapter = new KeycloakPolicyAdapter(
    {
      url: "http://127.0.0.1:62413",
      realm: "harness",
      resourceServerClientId: "harness-center",
    },
    async () => {
      forbiddenCalls += 1;
      return new Response("Forbidden", { status: 403 });
    },
  );
  await assert.rejects(
    forbiddenAdapter.findUserId("admin-token", "person_zeyu"),
    (error: unknown) => (error as { code?: unknown })?.code === "keycloak_admin_rejected",
  );
  assert.equal(forbiddenCalls, 1, "HTTP 403 must never retry");

  let unavailableCalls = 0;
  const unavailableAdapter = new KeycloakPolicyAdapter(
    {
      url: "http://127.0.0.1:62413",
      realm: "harness",
      resourceServerClientId: "harness-center",
    },
    async () => {
      unavailableCalls += 1;
      return new Response("Service Unavailable", { status: 503 });
    },
  );
  await assert.rejects(
    unavailableAdapter.findUserId("admin-token", "person_zeyu"),
    (error: unknown) =>
      (error as { code?: unknown; status?: unknown })?.code === "keycloak_admin_rejected" &&
      (error as { status?: unknown })?.status === 503,
  );
  assert.equal(unavailableCalls, 1, "HTTP 503 is an explicit availability rejection and must never retry");

  let writeCalls = 0;
  const writeAdapter = new KeycloakPolicyAdapter(
    {
      url: "http://127.0.0.1:62413",
      realm: "harness",
      resourceServerClientId: "harness-center",
    },
    async (input, init) => {
      const url = String(input);
      if (url.includes("/users?q=")) {
        return new Response(JSON.stringify([{ id: "user-uuid", username: "zeyu" }]), { status: 200 });
      }
      if ((init?.method ?? "GET").toUpperCase() === "PUT" && url.endsWith("/reset-password")) {
        writeCalls += 1;
        return new Response("Bad Gateway", { status: 502 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    },
  );
  await assert.rejects(
    writeAdapter.writePasswordCredential("admin-token", "person_zeyu", "secret-pass"),
    (error: unknown) =>
      (error as { code?: unknown; status?: unknown })?.code === "keycloak_admin_rejected" &&
      (error as { status?: unknown })?.status === 502,
  );
  assert.equal(writeCalls, 1, "non-idempotent PUT must never retry on HTTP 502");
});

test("KeycloakPolicyAdapter exhausts bounded warming retries and surfaces the underlying error", async () => {
  let persistent502Calls = 0;
  const gatewayAdapter = new KeycloakPolicyAdapter(
    {
      url: "http://127.0.0.1:62413",
      realm: "harness",
      resourceServerClientId: "harness-center",
    },
    async () => {
      persistent502Calls += 1;
      return new Response("Bad Gateway", { status: 502 });
    },
  );
  await assert.rejects(
    gatewayAdapter.findUserId("admin-token", "person_zeyu"),
    (error: unknown) =>
      (error as { code?: unknown; status?: unknown })?.code === "keycloak_admin_rejected" &&
      (error as { status?: unknown })?.status === 502,
  );
  assert.equal(persistent502Calls, 3, "GET must attempt initial request plus 2 warming retries");
});
