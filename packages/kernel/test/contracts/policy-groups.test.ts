// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { actionDeclarations, baseEntityPolicyActions, registeredArtifactActionPolicyActions } from "../../src/index.ts";
import { artifactEntityActionCatalog } from "../../src/domain/artifact-entity-actions.ts";
import { registerArtifactActionDeclarations } from "../../src/domain/artifact-action-declarations.ts";
import {
  assertAcyclicPolicyGroups,
  decodeAuthorizationResource,
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  encodeAuthorizationResource,
  minimumBasePolicyGroup,
  validatePolicyGroupScopes,
  type PolicyGroup,
} from "../../src/domain/policy-groups.ts";
import type { ActionDeclaration } from "../../src/domain/action-declaration.ts";

test("runtime declarations have one Base tier and scope; technical actions create no remote scopes", () => {
  // 138 → 136: people-set-role and people-bind were deleted by RBAC v2 S4 (dec_D60FAA451F24160E970323B6F3).
  // 136 → 138: daemon-service-install and daemon-service-uninstall (dec_089F1AE27C5DC0A3969062FE0D CH5).
  // RBAC v2 CH1 retires people-add and people-remove.
  // dec_CDDCFA8BB91A47BCE07B229E93 CH2 adds two maintainer actions.
  // F-8E80EE50: independently revocable repository reads belong to viewer.
  // dec_DBF9CCB96B1A7D35A3214615E1 CH2/CH6: the three handoff actions are owner-approved.
  // dec_4190D5EA63D9DD208CE946F133 / dec_5EC2631352B17EE2BF4979E37E: four Task GateRun actions.
  // dec_F01770FD0DCF72683B7C4C7A47/CH4: permission request lifecycle adds three host actions.
  // dec_12A87C0F08E4B8304C4BC25BA7/CH1,CH4: runtime steering is a canonical action declaration.
  // dec_4C06F7F902E91C4210020A9E75/CH2 retires task-ci; dec_FC266F3F44CD241481B7066540/CH1 authorizes six Decisions Provider actions.
  // Owner 2026-10-21 (W2, dec_E369B8616F50A6208B293997E7) deletes task-pr: PRs and CI waits move to the worker's gh.
  // Owner 2026-10-21 B3 (task_8ebc730e board) deletes task-code-doc-reconcile/repoint with the mechanism.
  // Owner 2026-10-23 (task_45b896d2) makes assign/unassign generic Actions for every assignable Entity kind;
  // the declaration inventory therefore grows from the prior 155 to 167; the two 2026-10-24
  // deletions (decision-supersede, task-adjudicate) land it at 165, then CH1 adds task-respond-review
  // and task-rework adds the owner return action.
  // task_90599b2e80d7db778e96419a2f (agenda B15) adds runtime-incident-dismiss: the owner's explicit close of an incident receipt.
  // Owner 2026-10-24 (task_a242ec14) deletes decision-supersede: supersede is driven by the relation.
  // dec_E369B8616F50A6208B293997E7/CH5 (W2-2) deletes task-adjudicate with the manual forward/return commands.
  // task_8c579f0d2c896668e2fd92ab85 adds six Todo action declarations.
  // task_c42e93a6c384624aba591b9b8b adds task-escalate and task-escalation-resolve.
  // dec_D90F19C8AAAF39747F8F0D6698/CH3/CH20: cold migration requires administrator authority.
  // dec_2C72644059ACA2D4BE30C07786/CH1 adds the sole global access management scope.
  assert.equal(actionDeclarations.find(({ kind }) => kind === "access-manage")?.policyTier, "admin");
  assert.equal(actionDeclarations.find(({ kind }) => kind === "access-manage")?.socketOwnerAuthority, false);
  assert.equal(
    actionDeclarations.find(({ kind }) => kind === "permission-request-decide")?.socketOwnerAuthority,
    false,
  );
  // task_6569c05452127015cf461219de: automatic claim policy is a node-local administrator action.
  // task_b61f743f47a04298a7a96704e0 adds the task witness run action.
  // task_e69543d4d51e21794937b7e713: independently revocable Fleet overview read (viewer).
  // task_a28bf79f248c4e59f2149f22ad: the own-session password change, not socket-owner authority.
  // dec_4276A0CEACD4D402F122295925 CH2 adds the dossier synthesis write.
  assert.equal(actionDeclarations.find(({ kind }) => kind === "dossier-synthesize")?.policyTier, "maintainer");
  // task_40631087c9b73555d721d87c33 (dec_42EB7B8F636C12381A447E52A3/CH1): FDE vertical/preset scaffold
  // adds host-local repo-write actions preset-init and vertical-init (180 -> 182).
  // task_2f3c763ad41a0af8acd75c418c: break-glass edge replica promotion (182 -> 183).
  // task_df089d8b9cc39ed80bd3a03e57 (dec_2B573FD17D82C9ADDE2FC69C5D): ha peer ask/reply/promote/handoff (183 -> 187).
  // task_264a7b96ca095b51af03dc8686: ha peer accept-handoff/takeover/checkpoint (187 -> 190).
  // task_4f12261e49c43e88193d00eef0 (dec_AAEC26DBB6F23BDF80876ABB2C/CH1,CH3): ha fleet center switch (190 -> 191).
  // task_b75af18a8ce517d88ee1cb2bd9 (dec_166C5D2EAB57F8BCA3F15107E2/CH2): ha channel deliver/send (191 -> 193).
  // task_211789c20aee8c48a40535b9ac (dec_166C5D2EAB57F8BCA3F15107E2/CH1,CH4): resident CEO config/start/stop/chat (193 -> 197).
  // task_119c1adc483dac7f320354417a (dec_mrbm7oli): resident CEO Phase 2 approve/reject (197 -> 199).
  // task_72457562bfa00acb8aa018d482 (dec_A7A88E2079CA1DE548234A6CC3): Commander PR 1 runtime-report (199 -> 200).
  // task_0cb0602df0442361e46ff018e9 (dec_D75C5F36D3E0C4D2346D4B3961): KB S1 kb-put & kb-mount (200 -> 202).
  // task_9765ac6aeefa19de69310e2b6c (dec_D75C5F36D3E0C4D2346D4B3961/CH3): KB S3 kb-publish (202 -> 203).
  // task_ee311f26260dffe0cb9b81d579 (dec_A7A88E2079CA1DE548234A6CC3): Commander PR 3 retires squad-run & squad-cancel (203 -> 201).
  // task_204f69de81190a1cfe94bc04aa: host-local edge-auto-upgrade (201 -> 202).
  // task_ea455c1073c11c23c40de1fafb: host-local CEO reset-session action (202 -> 203).
  // task_9e36029863da238e2854384992: Fleet disaster backup pull/restore (203 -> 205).
  // task_4e9b55c24da575cbf64ec8d3c9: admin task-transfer-owner authority transfer action (205 -> 206).
  // task_bf961d768b4b3113b588f24b2f: retire agent-run declaration per dec_6C9E3399972A2F06C046BA89DC/CH3 (206 -> 205).
  // task_734306f7d3c266e1a88aa81388: controlled PR hosting actions task-pr-rerun-failed, task-pr-update-branch, and task-land (205 -> 208).
  // dec_7AA16C3758FA4E0C4C177CEBBA/CH1 (Slice D1): retires migrate-import (208 -> 207).
  // Resident CEO adds ceo-delegate and ceo-cancel (207 -> 209).
  assert.equal(actionDeclarations.length, 209);
  for (const kind of ["ceo-delegate", "ceo-cancel"]) {
    const declaration = actionDeclarations.find((item) => item.kind === kind);
    assert.equal(declaration?.socketOwnerAuthority, false, kind);
    assert.equal(declaration?.policyTier, "admin", kind);
  }
  assert.equal(actionDeclarations.find(({ kind }) => kind === "access-password-change")?.socketOwnerAuthority, false);
  assert.equal(actionDeclarations.find(({ kind }) => kind === "migrate-storage")?.policyTier, "admin");
  assert.equal(actionDeclarations.find(({ kind }) => kind === "daemon-node-auto-claim")?.policyTier, "admin");
  assert.equal(actionDeclarations.find(({ kind }) => kind === "edge-auto-upgrade")?.policyTier, "admin");
  assert.equal(
    actionDeclarations.some(
      ({ kind }) => kind === "ci-observe-pull" || kind === "task-ci" || kind.startsWith("task-code-doc-"),
    ),
    false,
  );
  assert.equal(new Set(actionDeclarations.map((item) => item.policyAction)).size, actionDeclarations.length);
  assert.equal(actionDeclarations.find(({ kind }) => kind === "task-escalate")?.policyTier, "contributor");
  assert.equal(actionDeclarations.find(({ kind }) => kind === "task-escalation-resolve")?.policyTier, "maintainer");
  for (const declaration of actionDeclarations) {
    assert.ok(["viewer", "contributor", "maintainer", "admin"].includes(minimumBasePolicyGroup(declaration)));
  }
  assert.equal(actionDeclarations.find(({ kind }) => kind === "entity-pin")?.policyAction, "task/pin");
  assert.equal(actionDeclarations.find(({ kind }) => kind === "entity-unpin")?.policyAction, "task/unpin");
  assert.equal(actionDeclarations.find(({ kind }) => kind === "runtime-run")?.policyAction, "runtime-run");
  const groups = deriveBasePolicyGroups();
  for (const declaration of actionDeclarations) {
    const matching = groups.filter((group) => group.scopes.includes(declaration.policyAction));
    assert.deepEqual(
      matching.map((group) => group.id),
      declaration.ontology?.technical ? [] : [declaration.policyTier],
    );
  }
});

test("Base composite inheritance expands monotonically without a handwritten action mirror", () => {
  const groups = deriveBasePolicyGroups(),
    effective = (id: string) => effectivePolicyGroupScopes(groups, id);
  assert.deepEqual(effective("viewer"), ["fleet-overview-read", "repository-read"]);
  assert.equal(effective("contributor").length < effective("maintainer").length, true);
  assert.equal(effective("maintainer").length < effective("admin").length, true);
  assert.deepEqual(
    effective("admin"),
    [
      ...new Set([
        ...actionDeclarations.filter((item) => !item.ontology?.technical).map((item) => item.policyAction),
        ...baseEntityPolicyActions,
        ...registeredArtifactActionPolicyActions(),
      ]),
    ].sort(),
  );
});

test("a missing or unknown policy tier cannot silently leave the generated groups", () => {
  const invalid = { ...actionDeclarations[0], kind: "new-action", policyAction: "new-action", policyTier: undefined };
  assert.throws(
    () => deriveBasePolicyGroups([...actionDeclarations, invalid as unknown as ActionDeclaration]),
    /undefined/u,
  );
});

test("custom group inheritance accepts composition and rejects direct and transitive cycles", () => {
  const base = deriveBasePolicyGroups(),
    custom: PolicyGroup = { id: "release", base: false, scopes: ["task-submit"], composites: ["contributor"] };
  assert.ok(effectivePolicyGroupScopes([...base, custom], "release").includes("fact-record"));
  assert.throws(() => assertAcyclicPolicyGroups([{ ...custom, composites: ["release"] }]), /cycle/u);
  assert.throws(
    () =>
      assertAcyclicPolicyGroups([
        { ...custom, composites: ["audit"] },
        { id: "audit", base: false, scopes: [], composites: ["release"] },
      ]),
    /cycle/u,
  );
});

test("policy group admission checks graph validity before returning the first unknown provider scope", () => {
  const group: PolicyGroup = { id: "release", base: false, scopes: ["known", "unknown", "later"], composites: [] },
    observed: string[] = [];
  assert.equal(
    validatePolicyGroupScopes([group], (scope) => {
      observed.push(scope);
      return scope === "known";
    }),
    "unknown",
  );
  assert.deepEqual(observed, ["known", "unknown"]);
  assert.equal(
    validatePolicyGroupScopes([group], () => true),
    null,
  );
  assert.throws(
    () =>
      validatePolicyGroupScopes([{ ...group, composites: ["release"] }], () => {
        throw new Error("scope callback must not run before cycle validation");
      }),
    /cycle/u,
  );
});

test("fleet, repository, and EntityRef resources round-trip without widening scope", () => {
  const fleet = { kind: "fleet" } as const,
    repository = { kind: "repository", repoId: "canonical" } as const,
    entity = { kind: "entity", repoId: "canonical", entityRef: "task/task_123" } as const,
    encoded = [fleet, repository, entity].map(encodeAuthorizationResource);
  assert.deepEqual(encoded, ["@fleet", "canonical", "canonical:task/task_123"]);
  assert.deepEqual(encoded.map(decodeAuthorizationResource), [fleet, repository, entity]);
  // The fleet name is outside the repository id alphabet, so no repository can be registered under it.
  for (const invalid of ["", "@other", "Repo", "canonical:not-an-entity-ref", ":task/task_123"])
    assert.throws(() => decodeAuthorizationResource(invalid), invalid);
});

test("runtime Artifact kinds project one <kind>/<action> contributor scope per kind", () => {
  const identity = (kind: string) => ({
      field: "entityId",
      pattern: "^[A-Z][A-Z0-9]{0,15}-[a-f0-9]{32}$",
      refTemplate: `${kind}/{id}` as const,
    }),
    kindA = "entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94",
    kindB = "entity-kind/KND-2a6d1b8f0c4e5d7b9f3a1c2e4d6b8f05";
  registerArtifactActionDeclarations([
    { kind: kindA, actionCatalog: artifactEntityActionCatalog(kindA, identity(kindA)) },
    { kind: kindB, actionCatalog: artifactEntityActionCatalog(kindB, identity(kindB)) },
  ]);
  const groups = deriveBasePolicyGroups(),
    contributor = groups.find(({ id }) => id === "contributor");
  assert.ok(contributor);
  for (const kind of [kindA, kindB])
    for (const action of ["import", "update", "archive", "delete"])
      assert.ok(contributor.scopes.includes(`${kind}/${action}`), `${kind}/${action}`);
  assert.equal(
    contributor.scopes.some((scope) => scope.startsWith("entity/")),
    false,
  );
  assert.notEqual(`${kindA}/import`, `${kindB}/import`);
  assert.equal(effectivePolicyGroupScopes(groups, "admin").includes(`${kindA}/import`), true);
});
