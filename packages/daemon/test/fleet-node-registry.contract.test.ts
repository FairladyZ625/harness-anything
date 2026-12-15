// harness-test-tier: contract
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { getCACertificates } from "node:tls";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { identityNodeRegistry, prepareFleetCenterAdmission } from "../src/daemon-host/fleet-center-admission.ts";
import { createIdentitySession, centerCredentialFor } from "../src/daemon-host/authorization-provider.ts";
import { createDaemonHostLifecycleApi } from "../src/daemon-host/daemon-host-lifecycle-api.ts";
import { createCenterNodePrincipals } from "../src/daemon-host/fleet/center-listener-relocation.ts";
import type { FleetCenterOptions } from "../src/daemon-host/fleet/center-types.ts";
import { createNodeRetirementAdmission } from "../src/daemon-host/fleet/node-retirement.ts";
import { systemCaCertificates } from "../src/daemon-host/tls-ca-certificate.ts";
import { validateCertificateNames } from "../src/daemon-host/tls-listener-admission.ts";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { fakeKeycloak, keycloakIssuer, keycloakRealm, keycloakUrl } from "./keycloak.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("the node registry asks Keycloak who a node is and whether its credential is its own", async () => {
  const keycloak = fakeKeycloak(),
    credential = keycloak.node("edge-one", "operator-one"),
    registry = identityNodeRegistry(async () => ({
      url: keycloakUrl,
      realm: keycloakRealm,
      clientId: "harness-center",
      accessToken: "center-token",
      provider: new KeycloakPolicyAdapter(
        { url: keycloakUrl, realm: keycloakRealm, resourceServerClientId: "harness-center" },
        keycloak.fetch,
      ),
    }));
  assert.equal(await registry.authenticate("edge-one", credential), true);
  assert.equal(await registry.authenticate("edge-one", `${credential}-other`), false);
  assert.equal(await registry.authenticate("edge-unregistered", credential), false);
  assert.equal(await registry.nodeOwner("edge-one"), "operator-one");
  assert.equal(await registry.nodeOwner("edge-unregistered"), null);
  // Re-registration to another person is what the next frame reads; nothing is cached in between.
  keycloak.node("edge-one", "operator-two");
  assert.equal(await registry.nodeOwner("edge-one"), "operator-two");
  assert.equal(await registry.authenticate("edge-one", credential), true);
});

test("fleet center admission rejects unreadable TLS material before opening a listener", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-material-"));
  t.after(() => removeTempRepository(root));
  await assert.rejects(
    prepareFleetCenterAdmission({
      host: {} as Parameters<typeof prepareFleetCenterAdmission>[0]["host"],
      storage: undefined,
      userRoot: root,
      nodes: { authenticate: () => false, nodeOwner: () => null },
      payload: {
        port: 0,
        keyPath: path.join(root, "missing.key"),
        certPath: path.join(root, "missing.crt"),
        repoId: "repo",
        quotaBytes: 1,
      },
    }),
    /Fleet TLS --key .* could not be read/,
  );
});

test("TLS listener admission requires every configured SAN name", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-san-")),
    keyPath = path.join(root, "tls.key"),
    certPath = path.join(root, "tls.crt");
  t.after(() => removeTempRepository(root));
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
      "/CN=center.example.test",
      "-days",
      "1",
      "-addext",
      "subjectAltName=DNS:center.example.test,IP:192.168.1.20",
    ],
    { stdio: "ignore" },
  );
  const cert = readFileSync(certPath);
  assert.doesNotThrow(() => validateCertificateNames(cert, ["192.168.1.20", "center.example.test"]));
  assert.doesNotThrow(() => validateCertificateNames(cert, ["0.0.0.0", "::"]), "a wildcard bind names no address");
  assert.throws(
    () => validateCertificateNames(cert, ["192.168.1.21"]),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "cert_san_mismatch" &&
      error.message.includes("192.168.1.21"),
  );
  const cnOnlyKey = path.join(root, "cn-only.key"),
    cnOnlyCert = path.join(root, "cn-only.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      cnOnlyKey,
      "-out",
      cnOnlyCert,
      "-subj",
      "/CN=center.example.test",
      "-days",
      "1",
    ],
    { stdio: "ignore" },
  );
  assert.throws(
    () => validateCertificateNames(readFileSync(cnOnlyCert), ["center.example.test"]),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "cert_san_mismatch",
    "a subject common name does not stand in for a SAN entry",
  );
});

test("attachment status observes warming and detach without registry, build, projection or sibling reads", () => {
  const attached = { repoId: "repo", rootDir: "root", state: "attached" },
    pending = { ...attached, state: "warming" },
    warming = new Map([["repo", pending]]),
    cells = new Map([
      ["repo", { status: () => attached }],
      ["other", { status: () => assert.fail("sibling poll") }],
    ]),
    lifecycle = createDaemonHostLifecycleApi({ warming, cells } as unknown as Parameters<
      typeof createDaemonHostLifecycleApi
    >[0]),
    read = () => lifecycle.status({ attachment: "repo" }).repos;
  assert.deepEqual(read(), [pending]);
  warming.clear();
  assert.deepEqual(read(), [attached]);
  cells.delete("repo");
  assert.deepEqual(read(), []);
});

test("authority fetches share only the immutable union of bundled and system roots", () => {
  const roots = systemCaCertificates();
  assert.ok(Object.isFrozen(roots));
  assert.ok(roots === systemCaCertificates());
  assert.deepEqual(roots, [...new Set([...getCACertificates("bundled"), ...getCACertificates("system")])]);
});

test("warm Fleet frames recheck device ownership once and apply current token and repository policy", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-admission-"));
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "rbac"));
  writeFileSync(
    path.join(root, "rbac", "config.json"),
    JSON.stringify({ mode: "managed", url: keycloakUrl, realm: keycloakRealm }),
  );
  writeFileSync(path.join(root, "rbac", "center-client-secret"), "fixture");
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 }),
    kid = "test-key",
    nodeId = "edge-one",
    personId = "owner",
    clientId = "harness-node-edge-one",
    seconds = Math.floor(Date.now() / 1000),
    token = (claims: Record<string, unknown> = {}) => {
      const body = [
        { alg: "RS256", kid },
        {
          iss: keycloakIssuer,
          sub: "operator",
          aud: "harness-center",
          azp: clientId,
          harness_person_id: personId,
          scope: "openid",
          iat: seconds - 10,
          exp: seconds + 60,
          ...claims,
        },
      ]
        .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
        .join(".");
      return body + "." + sign("sha256", Buffer.from(body), privateKey).toString("base64url");
    },
    node = { nodeId, repoId: "repo", accessToken: token() },
    device = { nodeId, personId, state: "active", revocation: "complete" },
    calls: string[] = [];
  let now = seconds * 1000,
    allowed = true,
    rootsMs = 0;
  const oidc = createIdentitySession(root, {
    now: () => now,
    defaultCaCertificates: () => {
      const start = performance.now(),
        certificates = systemCaCertificates();
      rootsMs += performance.now() - start;
      return certificates;
    },
    fetch: async (input) => {
      const url = new URL(String(input)),
        endpoint = url.pathname.split("/").at(-1)!;
      calls.push(endpoint);
      if (endpoint === "token") return Response.json({ access_token: "admin", expires_in: 300 });
      if (endpoint === "certs")
        return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] });
      if (endpoint === "operator")
        return Response.json({ enabled: true, attributes: { harness_person_id: [personId] } });
      if (endpoint === "clients" && url.searchParams.get("clientId") === clientId)
        return Response.json([{ clientId, id: "uuid", attributes: { harness_device: JSON.stringify(device) } }]);
      throw new Error("Unexpected identity endpoint " + endpoint);
    },
  });
  t.after(() => oidc.close?.());
  const registry = identityNodeRegistry(async () => centerCredentialFor(await oidc.center())),
    nodeGate = createNodeRetirementAdmission(),
    host = {
      authorize: async (repoId, action, auth) => ({
        outcome:
          allowed && repoId === "repo" && action === "repository-read" && auth.oidcPrincipal?.scopes?.includes("openid")
            ? "allowed"
            : "denied",
      }),
    } as FleetCenterOptions["host"],
    { writerAuth, replicaAdmission } = createCenterNodePrincipals({
      options: {
        ...registry,
        host,
        stateRoot: path.join(root, "fleet"),
        verifyHuman: (auth) => oidc.bind(auth),
        verifyReplica: (auth) => oidc.bindReplica!(auth),
      } as FleetCenterOptions,
      nodeGate,
      writerEpoch: {} as Parameters<typeof createCenterNodePrincipals>[0]["writerEpoch"],
      ownedEpochFor: (repoId) => ({
        repoId,
        epoch: 1,
        holderId: "writer",
        version: 1,
        issuedAt: new Date(now).toISOString(),
      }),
    });
  assert.equal((await writerAuth(node)).oidcPrincipal?.personId, personId);
  t.diagnostic("COLD_IDENTITY " + JSON.stringify(calls));
  calls.length = 0;
  rootsMs = 0;
  const times = [];
  for (let i = 0; i < 32; i++) {
    const start = performance.now();
    await writerAuth(node);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  t.diagnostic(
    "WARM_IDENTITY " + JSON.stringify({ p50: times[15], p95: times[30], max: times[31], rootsMs, calls: calls.length }),
  );
  assert.deepEqual(calls, Array(32).fill("clients"));
  calls.length = 0;
  assert.equal((await replicaAdmission(node)).oidcPrincipal?.personId, personId);
  const businessCalls = calls.slice();
  t.diagnostic("BUSINESS_IDENTITY " + JSON.stringify(businessCalls));
  allowed = false;
  await assert.rejects(replicaAdmission(node), { code: "authorization_denied" });
  allowed = true;
  await assert.rejects(replicaAdmission({ ...node, repoId: "other" }), { code: "authorization_denied" });
  await assert.rejects(replicaAdmission({ ...node, accessToken: token({ scope: "profile" }) }), {
    code: "authorization_denied",
  });
  await assert.rejects(writerAuth(node, token({ azp: "harness-node-other" })), { code: "human_confirmation_required" });
  await assert.rejects(writerAuth(node, token({ aud: "other" })), { code: "human_confirmation_required" });
  device.revocation = "pending";
  await assert.rejects(writerAuth(node), { code: "node_owner_unregistered" });
  device.revocation = "complete";
  now += 60000;
  await assert.rejects(writerAuth(node), { code: "human_confirmation_required" });
  nodeGate.remove(nodeId);
  await assert.rejects(writerAuth(node), { code: "node_retired" });
  assert.deepEqual(businessCalls, ["clients"]);
});
