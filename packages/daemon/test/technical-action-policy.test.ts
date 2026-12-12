// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { actionDeclarations, deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { BuiltinPolicyAdapter } from "@harness-anything/authorization/builtin";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { readPolicyMetadata } from "@harness-anything/application/queries";
import { fakeKeycloak } from "./keycloak.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const config = { url: "http://127.0.0.1:8080", realm: "harness", resourceServerClientId: "harness-center" };
const technicalScopes = ["cli-local-effects", "daemon-local-state", "package-assets-build", "preset-convert-local"];
assert.deepEqual(
  actionDeclarations
    .filter((row) => row.ontology?.technical)
    .map((row) => row.policyAction)
    .sort(),
  technicalScopes,
);
const business = {
  id: "custom-business",
  base: false,
  scopes: ["task-create", "repository-read", "daemon-start"],
  composites: [],
};

function builtin(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-technical-policy-"));
  t.after(() => removeTempRepository(root));
  const adapter = new BuiltinPolicyAdapter({ userRoot: root });
  adapter.addUser({
    username: "owner",
    personId: "person-owner",
    displayName: "Owner",
    email: "owner@example.invalid",
    password: "fixture-password",
  });
  return { adapter, token: adapter.issueCenterToken() };
}

test("Keycloak scope and resource synchronization exclude technical actions and retain business and local-host scopes", async () => {
  const keycloak = fakeKeycloak(),
    adapter = new KeycloakPolicyAdapter(config, keycloak.fetch);
  keycloak.account("owner");
  await adapter.syncBasePolicy("fixture-admin");
  await adapter.claimRepositoryOwner("fixture-admin", "repo-owned", "owner");
  for (const scope of technicalScopes) {
    assert.equal(keycloak.scopes.has(scope), false, scope);
    assert.ok(
      [...keycloak.resources.values()].every((resource) => resource.scopes.every((row) => row.name !== scope)),
      scope,
    );
    assert.ok(
      [...keycloak.permissions.values()].every((permission) => !permission.scopes.includes(scope)),
      scope,
    );
  }
  for (const scope of business.scopes) {
    assert.equal(keycloak.scopes.has(scope), true, scope);
    assert.ok(
      [...keycloak.resources.values()].every((resource) => resource.scopes.some((row) => row.name === scope)),
      scope,
    );
  }
  assert.ok(keycloak.resources.size > 0);
});

test("Keycloak custom groups reject every technical scope while preserving ordinary host and repository scopes", () => {
  const adapter = new KeycloakPolicyAdapter(config, fakeKeycloak().fetch);
  adapter.validatePolicyGroups([business]);
  for (const scope of technicalScopes)
    assert.throws(
      () => adapter.validatePolicyGroups([{ ...business, scopes: [scope] }]),
      /Unknown Keycloak action scope/u,
    );
});

test("Keycloak technical scopes are unknown to both evaluation APIs and never reach the remote authority", async () => {
  const keycloak = fakeKeycloak(),
    requests: string[] = [];
  const adapter = new KeycloakPolicyAdapter(config, (url, init) => {
    requests.push(String(url));
    return keycloak.fetch(url, init);
  });
  for (const action of technicalScopes) {
    const resource = { kind: "fleet" as const };
    assert.equal(
      (await adapter.authorize({ userAccessToken: "fixture-user", action, resource })).reasonCode,
      "unknown_scope",
    );
    assert.equal(
      (await adapter.authorizePerson({ adminAccessToken: "fixture-admin", personId: "owner", action, resource }))
        .reasonCode,
      "unknown_scope",
    );
  }
  assert.deepEqual(requests, []);
});

test("built-in policy rejects technical custom groups and evaluation while retaining owner authority for business actions", async (t) => {
  const { adapter, token } = builtin(t);
  adapter.validatePolicyGroups([business]);
  for (const scope of technicalScopes)
    assert.throws(
      () => adapter.validatePolicyGroups([{ ...business, scopes: [scope] }]),
      /Unknown built-in action scope/u,
    );
  for (const action of [...technicalScopes, ...business.scopes]) {
    const decision = await adapter.authorizePerson({
      adminAccessToken: token,
      personId: "person-owner",
      action,
      resource: { kind: "fleet" },
    });
    assert.equal(decision.outcome, technicalScopes.includes(action) ? "denied" : "allowed", action);
    if (technicalScopes.includes(action)) assert.equal(decision.reasonCode, "unknown_scope", action);
  }
  const sync = await adapter.syncBasePolicy(token);
  assert.equal(sync.scopeCount, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin").length);
});

test("policy metadata from both production providers omits technical actions and retains all original policy declarations", async (t) => {
  const keycloak = new KeycloakPolicyAdapter(config, fakeKeycloak().fetch),
    local = builtin(t);
  for (const [provider, accessToken] of [
    [keycloak, "fixture-admin"],
    [local.adapter, local.token],
  ] as const) {
    const metadata = await readPolicyMetadata({ provider, accessToken });
    const actions = metadata.actions.map((row) => row.action);
    // dec_4276A0CEACD4D402F122295925/CH2: one canonical dossier synthesis action;
    // task_40631087c9b73555d721d87c33 (dec_42EB7B8F636C12381A447E52A3/CH1): FDE vertical/preset scaffold
    // adds host-local repo-write actions preset-init and vertical-init (176 -> 178).
    // task_2f3c763ad41a0af8acd75c418c: break-glass edge replica promotion (178 -> 179).
    // task_df089d8b9cc39ed80bd3a03e57 (dec_2B573FD17D82C9ADDE2FC69C5D): ha peer ask/reply/promote/handoff (179 -> 183).
    // task_264a7b96ca095b51af03dc8686: ha peer accept-handoff/takeover/checkpoint (183 -> 186).
    // task_4f12261e49c43e88193d00eef0 (dec_AAEC26DBB6F23BDF80876ABB2C/CH1,CH3): ha fleet center switch (186 -> 187).
    // task_b75af18a8ce517d88ee1cb2bd9 (dec_166C5D2EAB57F8BCA3F15107E2/CH2): ha channel deliver/send (187 -> 189).
    // task_211789c20aee8c48a40535b9ac (dec_166C5D2EAB57F8BCA3F15107E2/CH1,CH4): resident CEO config/start/stop/chat (189 -> 193).
    // task_119c1adc483dac7f320354417a (dec_mrbm7oli): resident CEO Phase 2 approve/reject (193 -> 195).
    // task_72457562bfa00acb8aa018d482 (dec_A7A88E2079CA1DE548234A6CC3): Commander PR 1 runtime-report (195 -> 196).
    // task_0cb0602df0442361e46ff018e9 (dec_D75C5F36D3E0C4D2346D4B3961): KB S1 kb-put & kb-mount (196 -> 198).
    // task_9765ac6aeefa19de69310e2b6c (dec_D75C5F36D3E0C4D2346D4B3961/CH3): KB S3 kb-publish (198 -> 199).
    // task_ee311f26260dffe0cb9b81d579 (dec_A7A88E2079CA1DE548234A6CC3): Commander PR 3 retires squad-run & squad-cancel (199 -> 197).
    // task_204f69de81190a1cfe94bc04aa: opt-in ha edge auto-upgrade (197 -> 198).
    // task_ea455c1073c11c23c40de1fafb: resident CEO reset-session (198 -> 199).
    // task_9e36029863da238e2854384992: Fleet disaster backup pull/restore (199 -> 201).
    // task_4e9b55c24da575cbf64ec8d3c9: admin task-transfer-owner (201 -> 202).
    // task_bf961d768b4b3113b588f24b2f: retires agent-run declaration per dec_6C9E3399972A2F06C046BA89DC/CH3 (202 -> 201).
    // task_734306f7d3c266e1a88aa81388: controlled PR hosting actions task-pr-rerun-failed, task-pr-update-branch, task-land (201 -> 204).
    // dec_7AA16C3758FA4E0C4C177CEBBA/CH1 (Slice D1): retires migrate-import (204 -> 203).
    // Resident CEO adds ceo-delegate and ceo-cancel (203 -> 205).
    assert.equal(actions.length, 205);
    assert.ok(actions.includes("ceo-delegate"));
    assert.ok(actions.includes("ceo-cancel"));
    assert.equal(actions.includes("agent-run"), false);
    assert.ok(actions.includes("task-transfer-owner"));
    assert.ok(actions.includes("dossier-synthesize"));
    for (const scope of technicalScopes) assert.equal(actions.includes(scope), false, scope);
    for (const scope of business.scopes) assert.equal(actions.includes(scope), true, scope);
  }
});
