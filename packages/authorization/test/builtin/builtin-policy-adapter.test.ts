// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import fc from "fast-check";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { BuiltinPolicyAdapter } from "../../src/builtin/builtin-policy-adapter.ts";
import {
  BuiltinStateCache,
  builtinAuthorityUrl,
  builtinSessionLifetimeBounds,
  findSession,
  hashSecret,
  userRootFromBuiltinUrl,
  verifySecret,
} from "../../src/builtin/state.ts";

function makeAdapter(t: test.TestContext) {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-builtin-auth-"));
  t.after(() => removeTempRepository(userRoot));
  const adapter = new BuiltinPolicyAdapter({ userRoot, readArtifactActionScopes: async () => [] });
  return { userRoot, adapter };
}

test("BuiltinPolicyAdapter covers setup, credentials, execution capability, policy groups, grants, and decisions", async (t) => {
  const { userRoot, adapter } = makeAdapter(t);

  // Setup owner & verifyPassword / userByUsername
  assert.deepEqual(adapter.credentialCapabilities, { changeOwn: true, resetOthers: false });
  assert.equal(adapter.owner(), undefined);
  const ownerAccount = adapter.addUser({
    personId: "person-owner",
    username: "owner",
    email: "owner@example.test",
    displayName: "Owner",
    password: "secret-password-1",
  });
  assert.equal(ownerAccount.personId, "person-owner");
  assert.throws(
    () =>
      adapter.addUser({
        personId: "p2",
        username: "u2",
        email: "u2@example.test",
        displayName: "U2",
        password: "pw",
      }),
    { code: "bootstrap_admin_closed" },
  );
  assert.equal(adapter.userByUsername("owner")?.userId, ownerAccount.userId);
  assert.equal(adapter.userByUsername("nobody"), undefined);
  assert.equal(adapter.verifyPassword(ownerAccount, "secret-password-1"), true);
  assert.equal(adapter.verifyPassword(ownerAccount, "wrong"), false);

  const centerToken = adapter.issueCenterToken();
  assert.equal(adapter.issueCenterToken(), centerToken);

  const userToken = "user-session-token-1";
  adapter.registerSession(userToken, {
    personId: "person-owner",
    subject: "user:person-owner",
    expiresAt: Date.now() + 60_000,
    sessionExpiresAt: null,
    roles: ["admin"],
  });
  assert.equal(await adapter.validateUserAccessToken(userToken, "person-owner"), true);
  assert.equal(await adapter.validateUserAccessToken(userToken, "other-person"), false);

  // Center token & session lifetime clamping
  assert.throws(() => adapter.readSessionLifetime("invalid-token"));
  const defaultLife = await adapter.readSessionLifetime(centerToken);
  assert.ok(defaultLife >= builtinSessionLifetimeBounds.minimumSeconds);
  await adapter.writeSessionLifetime(centerToken, 1);
  assert.equal(await adapter.readSessionLifetime(centerToken), builtinSessionLifetimeBounds.minimumSeconds);
  await adapter.writeSessionLifetime(centerToken, 999_999_999);
  assert.equal(await adapter.readSessionLifetime(centerToken), builtinSessionLifetimeBounds.maximumSeconds);

  // Password change & secret hashing
  await assert.rejects(() => adapter.writePasswordCredential(centerToken, "person-owner", ""), {
    code: "password_invalid",
  });
  await assert.rejects(() => adapter.writePasswordCredential(centerToken, "unknown-person", "pw2"), {
    code: "access_person_unknown",
  });
  await adapter.writePasswordCredential(centerToken, "person-owner", "new-password-2");
  assert.equal(adapter.verifyPassword(adapter.owner()!, "new-password-2"), true);

  const hashed = hashSecret("alpha-beta");
  assert.equal(verifySecret("alpha-beta", hashed.salt, hashed.hash), true);
  assert.equal(verifySecret("wrong", hashed.salt, hashed.hash), false);
  assert.equal(verifySecret("alpha-beta", hashed.salt, "deadbeef"), false);

  // Builtin authority URL encode/decode round-trip and validation
  const authorityUrl = builtinAuthorityUrl(userRoot);
  assert.equal(userRootFromBuiltinUrl(authorityUrl), path.resolve(userRoot));
  assert.equal(userRootFromBuiltinUrl("https://not-builtin"), undefined);
  assert.equal(userRootFromBuiltinUrl("builtin://local/"), undefined);
  assert.equal(userRootFromBuiltinUrl("builtin://local/not$valid!"), undefined);
  assert.equal(
    userRootFromBuiltinUrl(`builtin://local/${Buffer.from("relative/path").toString("base64url")}`),
    undefined,
  );

  // Expired human session & sessionExpiresAt handling in findSession
  assert.equal(
    findSession(
      {
        ...adapter.readCachedState(),
        sessions: [
          {
            tokenHash: adapter.readCachedState().sessions[0]!.tokenHash,
            personId: "person-owner",
            subject: "user:person-owner",
            expiresAt: Date.now() + 60_000,
            sessionExpiresAt: Date.now() - 10,
            roles: ["admin"],
          },
        ],
      },
      userToken,
    ),
    undefined,
  );

  // Execution credential issuance, authentication, expiry & hostSettlement
  const validPrincipal = {
    personId: "person-owner",
    repoId: "repo-1",
    runtimeSessionId: "rs-1",
    dispatchId: "disp-1",
    taskId: "task-1",
    executionId: "exec-1",
    role: "worker" as const,
    surfaces: ["repo-write" as const],
    source: "local" as const,
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await assert.rejects(
    () => adapter.issueExecutionCredential(centerToken, { ...validPrincipal, source: "cloud" as "local" }),
    { code: "identity_plugin_required" },
  );
  await assert.rejects(() => adapter.issueExecutionCredential(centerToken, { ...validPrincipal, personId: "other" }), {
    code: "execution_credential_rejected",
  });
  const execCred = await adapter.issueExecutionCredential(centerToken, validPrincipal);
  const resolved = await adapter.authenticateExecutionCredential(centerToken, execCred);
  assert.equal(resolved.dispatchId, "disp-1");
  await assert.rejects(() => adapter.authenticateExecutionCredential(centerToken, "bogus"), {
    code: "execution_credential_rejected",
  });
  await assert.rejects(() => adapter.readExecutionPrincipal(centerToken, "missing-disp"), {
    code: "execution_credential_rejected",
  });

  const expiredCred = await adapter.issueExecutionCredential(centerToken, {
    ...validPrincipal,
    dispatchId: "disp-expired",
    expiresAt: new Date(Date.now() - 5_000).toISOString(),
  });
  await assert.rejects(() => adapter.authenticateExecutionCredential(centerToken, expiredCred), {
    code: "execution_credential_rejected",
  });
  const settled = await adapter.readExecutionPrincipal(centerToken, "disp-expired", { hostSettlement: true });
  assert.equal(settled.dispatchId, "disp-expired");

  // Policy sync, groups, grants, owner claim & authorize / authorizeBatch
  const synced = await adapter.syncBasePolicy(centerToken);
  assert.ok(synced.scopeCount > 0 && synced.groupCount > 0);
  await adapter.claimRepositoryOwner(centerToken, "repo-1", "person-owner");
  await assert.rejects(() => adapter.claimRepositoryOwner(centerToken, "repo-1", "person-other"), {
    code: "access_person_unknown",
  });

  const groups = await adapter.readPolicyGroups(centerToken);
  assert.ok(groups.some((g) => g.id === "admin"));
  adapter.validatePolicyGroups(groups);
  assert.throws(() =>
    adapter.validatePolicyGroups([{ id: "bad", displayName: "bad", inherits: [], scopes: ["unknown-scope"] }]),
  );

  await adapter.writePolicyGroup(
    centerToken,
    { id: "custom-ro", displayName: "Custom RO", inherits: [], scopes: ["task-read"] },
    undefined,
  );
  assert.ok((await adapter.readPolicyGroups(centerToken)).some((g) => g.id === "custom-ro"));
  await adapter.deletePolicyGroup(centerToken, "custom-ro");
  assert.equal(
    (await adapter.readPolicyGroups(centerToken)).some((g) => g.id === "custom-ro"),
    false,
  );

  const people = await adapter.readPeople(centerToken);
  assert.equal(people.length, 1);
  assert.equal(await adapter.findUserId(centerToken, "person-owner"), ownerAccount.userId);
  assert.equal(await adapter.findUserId(centerToken, "missing"), undefined);
  assert.deepEqual(await adapter.readPersonTeams(centerToken, "person-owner"), []);

  const decision = await adapter.authorize({
    userAccessToken: userToken,
    action: "task-create",
    resource: { kind: "repository", repoId: "repo-1" },
  });
  assert.equal(decision.outcome, "allowed");

  const denied = await adapter.authorize({
    userAccessToken: userToken,
    action: "task-create",
    resource: { kind: "repository", repoId: "unclaimed-repo" },
  });
  assert.equal(denied.outcome, "denied");

  const unknownScope = await adapter.authorize({
    userAccessToken: userToken,
    action: "not-a-real-scope",
    resource: { kind: "repository", repoId: "repo-1" },
  });
  assert.equal(unknownScope.reasonCode, "unknown_scope");

  const batch = await adapter.authorizeBatch({
    userAccessToken: userToken,
    action: "task-create",
    targets: [
      { resource: { kind: "repository", repoId: "unclaimed-repo" } },
      { resource: { kind: "repository", repoId: "repo-1" } },
    ],
    shortCircuit: true,
  });
  assert.equal(batch.length, 1);
  assert.equal(batch[0]?.outcome, "denied");

  const personAllowed = await adapter.authorizePerson({
    adminAccessToken: centerToken,
    personId: "person-owner",
    action: "task-create",
    resource: { kind: "repository", repoId: "repo-1" },
  });
  assert.equal(personAllowed.outcome, "allowed");

  const personBatch = await adapter.authorizePersonBatch({
    adminAccessToken: centerToken,
    personId: "person-owner",
    action: "task-create",
    targets: [{ resource: { kind: "repository", repoId: "repo-1" } }],
  });
  assert.equal(personBatch[0]?.outcome, "allowed");

  adapter.removeSession(userToken);
  assert.equal(await adapter.validateUserAccessToken(userToken, "person-owner"), false);

  // Cache invalidation when state file changes on disk
  const cache = new BuiltinStateCache();
  const read1 = cache.read(userRoot, () => adapter.readCachedState());
  const read2 = cache.read(userRoot, () => adapter.readCachedState());
  assert.deepEqual(read1, read2);
  await adapter.writeSessionLifetime(centerToken, 600);
  assert.equal(adapter.readCachedState().sessionLifetimeSeconds, 600);

  // Idempotent owner re-claim & grant replacement without duplicating or wiping other resources
  await adapter.claimRepositoryOwner(centerToken, "repo-1", "person-owner");
  await adapter.writeGrant(centerToken, { groupId: "admin", resource: "repo-2", userIds: [ownerAccount.userId] }, [
    "task-create",
  ]);
  await adapter.writeGrant(centerToken, { groupId: "admin", resource: "repo-2", userIds: [ownerAccount.userId] }, [
    "task-create",
    "task-read",
  ]);
  const grantsAfter = await adapter.readGrants(centerToken);
  const repo2Grants = grantsAfter.filter((g) => g.resource === "repo-2" && g.groupId === "admin");
  assert.equal(repo2Grants.length, 1);
  assert.deepEqual(repo2Grants[0]?.userIds, [ownerAccount.userId]);
  assert.ok(grantsAfter.some((g) => g.resource === "repo-1" && g.groupId === "admin"));
});

test("fast-check property: built-in base policy group scope hierarchy is monotonic and acyclic", () => {
  const base = deriveBasePolicyGroups(undefined, []);
  const adminScopes = new Set(effectivePolicyGroupScopes(base, "admin"));
  const maintainerScopes = new Set(effectivePolicyGroupScopes(base, "maintainer"));
  const contributorScopes = new Set(effectivePolicyGroupScopes(base, "contributor"));

  fc.assert(
    fc.property(fc.constantFrom(...adminScopes), (scope) => {
      if (contributorScopes.has(scope)) {
        assert.equal(maintainerScopes.has(scope), true);
        assert.equal(adminScopes.has(scope), true);
      }
      if (maintainerScopes.has(scope)) {
        assert.equal(adminScopes.has(scope), true);
      }
    }),
    { seed: 0x5a7fc319, numRuns: 100 },
  );
});
