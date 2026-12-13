// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { pruneExpiredExecutionClients } from "../../src/keycloak/keycloak-execution-credential.ts";
import { KeycloakPolicyAdapter } from "../../src/keycloak/keycloak-policy-adapter.ts";

interface MockClient {
  readonly id: string;
  readonly clientId: string;
  readonly enabled: boolean;
  readonly attributes?: Record<string, string>;
}

function makeExecutionClient(id: string, dispatchId: string, expiresAt: string, enabled = true): MockClient {
  return {
    id,
    clientId: `harness-execution-${dispatchId}`,
    enabled,
    attributes: {
      harness_execution: JSON.stringify({
        personId: "person-1",
        repoId: "repo-1",
        runtimeSessionId: `runtime-${dispatchId}`,
        dispatchId,
        taskId: "task-1",
        executionId: "exec-1",
        role: "implementation",
        source: "local",
        expiresAt,
      }),
    },
  };
}

function mockClientAdmin(initialClients: readonly MockClient[], options?: { readonly concurrentDeleteId?: string }) {
  const clients = [...initialClients],
    deletedIds: string[] = [];
  const request = async (path: string, init?: RequestInit, allowNotFound = false): Promise<Response> => {
    const method = init?.method ?? "GET";
    if (method === "GET" && path.startsWith("/clients?")) {
      const url = new URL(`https://kc.local${path}`),
        first = Number(url.searchParams.get("first") ?? 0),
        max = Number(url.searchParams.get("max") ?? clients.length),
        query = url.searchParams.get("clientId") ?? "",
        search = url.searchParams.get("search") === "true",
        matched = clients.filter((client) => (search ? client.clientId.includes(query) : client.clientId === query));
      return new Response(JSON.stringify(matched.slice(first, first + max)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "DELETE" && path.startsWith("/clients/")) {
      const id = decodeURIComponent(path.slice("/clients/".length));
      if (id === options?.concurrentDeleteId) {
        const index = clients.findIndex((client) => client.id === id);
        if (index !== -1) clients.splice(index, 1);
        deletedIds.push(id);
        if (allowNotFound) return new Response(null, { status: 404 });
        throw Object.assign(new Error(`HTTP 404`), { code: "keycloak_admin_rejected", status: 404 });
      }
      const index = clients.findIndex((client) => client.id === id);
      if (index === -1) {
        if (allowNotFound) return new Response(null, { status: 404 });
        throw Object.assign(new Error(`HTTP 404`), { code: "keycloak_admin_rejected", status: 404 });
      }
      clients.splice(index, 1);
      deletedIds.push(id);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected Admin REST call: ${method} ${path}`);
  };
  return { clients, deletedIds, request };
}

test("pruneExpiredExecutionClients deletes expired execution clients across pages while preserving live, disabled-live, malformed, and non-execution clients", async () => {
  const nowMs = Date.parse("2026-11-29T12:00:00.000Z"),
    admin = mockClientAdmin([
      { id: "c-center", clientId: "harness-center", enabled: true },
      { id: "c-gui", clientId: "harness-gui", enabled: true },
      { id: "c-node", clientId: "harness-node-edge-1", enabled: true },
      // Substring match that does NOT start with harness-execution- must never be deleted.
      {
        id: "c-substring",
        clientId: "other-harness-execution-decoy",
        enabled: true,
        attributes: { harness_execution: JSON.stringify({ expiresAt: "2020-01-01T00:00:00.000Z" }) },
      },
      makeExecutionClient("e-1", "dispatch-expired-1", "2026-11-28T00:00:00.000Z"),
      makeExecutionClient("l-1", "dispatch-live-1", "2026-11-29T18:00:00.000Z"),
      makeExecutionClient("e-2", "dispatch-expired-2", "2026-11-29T11:59:59.000Z"),
      // Exact boundary expiresAt === nowMs is expired and deleted.
      makeExecutionClient("e-3", "dispatch-expired-boundary", "2026-11-29T12:00:00.000Z"),
      // Active revoked (disabled) but unexpired execution client must be preserved for audit reporting.
      makeExecutionClient("l-revoked", "dispatch-disabled-live", "2026-11-29T18:00:00.000Z", false),
      // Explicit revocation tombstones (revoked: true) must never be deleted even when expiresAt is absent or past.
      {
        id: "t-revoked",
        clientId: "harness-execution-dispatch-revoked-tombstone",
        enabled: false,
        attributes: {
          harness_execution: JSON.stringify({
            dispatchId: "dispatch-revoked-tombstone",
            revoked: true,
            revokedAt: "2020-01-01T00:00:00.000Z",
            expiresAt: "2020-01-01T00:00:00.000Z",
          }),
        },
      },
      // Malformed / unreadable metadata must never be deleted blindly.
      {
        id: "m-1",
        clientId: "harness-execution-malformed-json",
        enabled: true,
        attributes: { harness_execution: "{not-json" },
      },
      {
        id: "m-2",
        clientId: "harness-execution-missing-expiry",
        enabled: true,
        attributes: { harness_execution: JSON.stringify({ dispatchId: "missing-expiry" }) },
      },
      makeExecutionClient("e-4", "dispatch-expired-4", "2026-11-20T00:00:00.000Z"),
      makeExecutionClient("e-5", "dispatch-expired-5", "2026-11-21T00:00:00.000Z"),
    ]);

  const receipt = await pruneExpiredExecutionClients({ request: admin.request }, { nowMs, pageSize: 3 });

  assert.equal(receipt.deleted, 5);
  assert.equal(receipt.truncated, false);
  assert.deepEqual(admin.deletedIds.sort(), ["e-1", "e-2", "e-3", "e-4", "e-5"]);
  assert.deepEqual(
    admin.clients.map((client) => client.clientId),
    [
      "harness-center",
      "harness-gui",
      "harness-node-edge-1",
      "other-harness-execution-decoy",
      "harness-execution-dispatch-live-1",
      "harness-execution-dispatch-disabled-live",
      "harness-execution-dispatch-revoked-tombstone",
      "harness-execution-malformed-json",
      "harness-execution-missing-expiry",
    ],
  );
});

test("pruneExpiredExecutionClients enforces maxDeletes and maxPages bounds and tolerates concurrent 404", async () => {
  const nowMs = Date.parse("2026-11-29T12:00:00.000Z"),
    admin = mockClientAdmin(
      Array.from({ length: 10 }, (_, index) =>
        makeExecutionClient(`e-${index}`, `dispatch-${index}`, "2026-11-01T00:00:00.000Z"),
      ),
      { concurrentDeleteId: "e-1" },
    );

  const firstPass = await pruneExpiredExecutionClients(
    { request: admin.request },
    { nowMs, pageSize: 3, maxDeletes: 4 },
  );
  assert.equal(firstPass.deleted, 4);
  assert.equal(firstPass.truncated, true);
  assert.equal(admin.clients.length, 6);

  const secondPass = await pruneExpiredExecutionClients(
    { request: admin.request },
    { nowMs, pageSize: 2, maxPages: 1 },
  );
  assert.equal(secondPass.deleted, 2);
  assert.equal(secondPass.truncated, true);
  assert.equal(admin.clients.length, 4);

  const drainPass = await pruneExpiredExecutionClients({ request: admin.request }, { nowMs, pageSize: 3 });
  assert.equal(drainPass.deleted, 4);
  assert.equal(drainPass.truncated, false);
  assert.equal(admin.clients.length, 0);
});

test("pruneExpiredExecutionClients fails closed when Admin REST returns an error or malformed payload", async () => {
  await assert.rejects(
    pruneExpiredExecutionClients({
      request: async () => new Response(JSON.stringify({ not: "an-array" }), { status: 200 }),
    }),
    /non-array response/u,
  );
  await assert.rejects(
    pruneExpiredExecutionClients({
      request: async () => {
        throw Object.assign(new Error("Keycloak Admin REST /clients returned HTTP 500."), {
          code: "keycloak_admin_rejected",
          status: 500,
        });
      },
    }),
    { code: "keycloak_admin_rejected", status: 500 },
  );
});

test("KeycloakPolicyAdapter.pruneExpiredExecutionClients refreshes an expired center token once and prunes expired clients", async () => {
  const nowMs = Date.parse("2026-11-29T12:00:00.000Z"),
    admin = mockClientAdmin([
      { id: "c-node", clientId: "harness-node-edge-1", enabled: true },
      makeExecutionClient("e-1", "dispatch-expired", "2026-11-01T00:00:00.000Z"),
      makeExecutionClient("l-1", "dispatch-live", "2026-11-30T00:00:00.000Z"),
    ]);
  let refreshCount = 0;
  const adapter = new KeycloakPolicyAdapter(
    { url: "https://kc.local", realm: "harness", resourceServerClientId: "harness-center" },
    async (input, init) => {
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") === "Bearer stale-token") return new Response(null, { status: 401 });
      const url = new URL(String(input)),
        prefix = "/admin/realms/harness",
        route = `${url.pathname.slice(prefix.length)}${url.search}`;
      return admin.request(route, init, init?.method === "DELETE");
    },
    async () => {
      refreshCount += 1;
      return "fresh-token";
    },
  );

  const receipt = await adapter.pruneExpiredExecutionClients("stale-token", { nowMs });
  assert.equal(refreshCount, 1);
  assert.equal(receipt.deleted, 1);
  assert.deepEqual(
    admin.clients.map((client) => client.clientId),
    ["harness-node-edge-1", "harness-execution-dispatch-live"],
  );
});
