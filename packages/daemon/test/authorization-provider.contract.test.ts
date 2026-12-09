// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import { readArtifactActionScopes } from "../src/daemon-host/authorization-provider.ts";
import { daemonOidcCenterSelections } from "../src/daemon-host/authorization-provider.ts";
import { authorizationFetch } from "../src/daemon-host/tls-ca-certificate.ts";
import { evaluateRepoCellAction, authorizeRepoCellAction } from "../src/daemon-host/repo-cell-authorization.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("the daemon OIDC selection entrypoint binds provider field names for one-argument callers", () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-oidc-center-selection-contract-"));
  try {
    const selections = daemonOidcCenterSelections(userRoot),
      selection = {
        issuer: "https://center.example.test/realms/harness",
        authority: {
          url: "https://center.example.test",
          realm: "harness",
          clientId: "harness-gui",
          clientSecret: "must-not-persist",
        },
      };
    selections.write(undefined, selection);
    assert.deepEqual(selections.read(), {
      issuer: selection.issuer,
      authority: {
        url: selection.authority.url,
        realm: selection.authority.realm,
        clientId: selection.authority.clientId,
      },
    });
    assert.equal(selections.key().length, 64);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("an injected non-Keycloak provider authorizes through the real daemon and kernel boundary", async () => {
  const requests: string[] = [];
  const provider: NonNullable<NonNullable<RepoCellBinding["identityAuthorization"]>["session"]>["provider"] = {
    policyRef: "local-policy@1",
    authority: "local",
    deniedReasonCode: "local_denied",
    validateUserAccessToken: async () => true,
    authorizePerson: async () => {
      throw new Error("no center credential is used by this session");
    },
    authorize: async ({ action, resource }) => {
      requests.push(action);
      assert.deepEqual(resource, { kind: "repository", repoId: "repo-local" });
      return { outcome: "allowed", reasonCode: "local_allowed", resource: "repo-local", scope: action };
    },
  };
  const binding: RepoCellBinding = {
    actor: { principal: { personId: "local-person" }, executor: null },
    source: "local",
    identityAuthorization: {
      session: {
        provider,
        personId: "local-person",
        accessToken: "local-session",
        url: "local:",
        realm: "local",
        clientId: "local",
      },
    },
  };
  const input = {
    action: { kind: "task-create" as const, title: "local provider" },
    binding,
    actionId: "local-action",
    repoId: "repo-local",
    revision: 3,
    now: "2026-11-01T00:00:00Z",
  };
  const decision = await evaluateRepoCellAction(input);
  assert.equal(decision.policyRef, "local-policy@1");
  const result = authorizeRepoCellAction({ ...input, binding: { ...binding, authorizationDecision: decision } });
  assert.equal(result.outcome, "allowed");
  assert.deepEqual(requests, ["task-create"]);
  assert.equal(
    authorizeRepoCellAction({ ...input, revision: 4, binding: { ...binding, authorizationDecision: decision } })
      .outcome,
    "denied",
  );
});

test("policy sync reads accepted repository declarations without the writer registry", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-artifact-scopes-")),
    userRoot = path.join(parent, "user"),
    repoRoot = path.join(parent, "repo"),
    defaultVertical = path.join(import.meta.dirname, "../../preset/assets/software-coding/vertical.json");
  try {
    mkdirSync(path.join(repoRoot, "harness"), { recursive: true });
    writeFileSync(path.join(repoRoot, "harness", "harness.yaml"), "{}\n");
    const definition = JSON.parse(readFileSync(defaultVertical, "utf8")) as {
      entityKinds: Record<string, unknown>[];
    };
    const retiredSeed = definition.entityKinds.find((entity) => entity.entityType === "artifact") as Record<
      string,
      unknown
    >;
    retiredSeed.retired = true;
    definition.entityKinds.push({
      kindId: "KND-44444444444444444444444444444444",
      id: "custom-note",
      entityType: "artifact",
      schemaVersions: [{ version: 1, attributes: {} }],
      idPrefix: "CN",
      display: { singular: "Custom Note", plural: "Custom Notes" },
      descriptorSchemaRef: "schema://artifact-descriptor",
      store: { pathTemplate: "entities/custom-notes/{id}.json" },
      locatorKinds: ["repository-path"],
      retired: true,
    });
    writeFileSync(
      path.join(repoRoot, "harness", "vertical.json"),
      JSON.stringify({ schema: "repository-vertical-declaration/v1", revision: 1, definition }),
    );
    writeDaemonRegistryRepo({
      userRoot,
      repoId: "repo-scopes",
      canonicalRoot: repoRoot,
      authoredBranch: "main",
      mode: "local",
    });
    const scopes = await readArtifactActionScopes(userRoot)();
    assert.ok(scopes.length >= 12);
    assert.equal(
      scopes.includes("entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94/import"),
      false,
      "the repository declaration retires this bundled kind",
    );
    assert.ok(scopes.includes("entity-kind/KND-2a6d1b8f0c4e5d7b9f3a1c2e4d6b8f05/import"));
    assert.ok(scopes.includes("entity-kind/KND-2a6d1b8f0c4e5d7b9f3a1c2e4d6b8f05/update"));
    assert.equal(
      scopes.includes("entity-kind/KND-44444444444444444444444444444444/import"),
      false,
      "a retired repo kind must not regain import from the bundled seed",
    );
    assert.ok(scopes.includes("entity-kind/KND-44444444444444444444444444444444/update"));
    assert.equal(
      scopes.includes("entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94/import"),
      false,
      "a retired seed kind is replaced by the repository declaration",
    );
  } finally {
    removeTempRepository(parent);
  }
});

test("an authority transport reads the current global fetch on every request", async () => {
  const original = globalThis.fetch,
    first = async () => new Response("first"),
    second = async () => new Response("second");
  try {
    globalThis.fetch = first as typeof fetch;
    const transport = authorizationFetch({});
    assert.equal(await (await transport("http://127.0.0.1/one")).text(), "first");
    // A host that installs an interceptor after the daemon opened must still see authorization traffic.
    globalThis.fetch = second as typeof fetch;
    assert.equal(await (await transport("http://127.0.0.1/two")).text(), "second");
  } finally {
    globalThis.fetch = original;
  }
});
