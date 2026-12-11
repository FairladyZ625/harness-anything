// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  actionAuthorizationTarget,
  actorAuthorizationRef,
  createWriteAuthorizationBoundary,
  isAuthorizationScopeMismatch,
  resourceScopeForAuthorizedWrite,
  type AuthorizedWriteScopeInput,
} from "../../src/domain/authorization-capability.ts";

const actor = { principal: { personId: "person_owner" }, executor: null } as const;
const agentActor = {
  principal: { personId: "person_owner" },
  executor: { kind: "agent" as const, id: "agent_1" },
};

function scopeInput(overrides: Partial<AuthorizedWriteScopeInput> = {}): AuthorizedWriteScopeInput {
  return {
    action: "task-amend",
    repoId: "repo-1",
    actor,
    targetEntityRef: "task/task_a",
    tenantId: "tenant-a",
    projectId: "project-a",
    claimFence: "fence-a",
    writerEpoch: 3,
    ...overrides,
  };
}

function makeBoundary() {
  return createWriteAuthorizationBoundary(
    (input: { readonly scope: AuthorizedWriteScopeInput; readonly allowed: boolean }) => ({
      outcome: input.allowed ? "allowed" : "denied",
    }),
    (_decision, input) => input.scope,
  );
}

function mismatch(run: () => void): void {
  assert.throws(run, (error: unknown) => {
    assert.equal(isAuthorizationScopeMismatch(error), true);
    assert.equal((error as { readonly code?: string }).code, "authorization_scope_mismatch");
    return true;
  });
}

test("an allowed verdict issues a frozen capability for persistence", async () => {
  const boundary = makeBoundary();
  const { capability } = await boundary.authorize({ scope: scopeInput({ actor: agentActor }), allowed: true });
  assert.ok(capability);
  assert.equal(Object.isFrozen(capability), true);
  assert.equal(Object.isFrozen(capability.actor), true);
  assert.equal(Object.isFrozen(capability.actor.principal), true);
  assert.equal(Object.isFrozen(capability.actor.executor), true);
  let revision = 0;
  const result = boundary.commit(capability, resourceScopeForAuthorizedWrite(scopeInput({ actor: agentActor })), () => {
    revision += 1;
    return "applied";
  });
  assert.equal(result, "applied");
  assert.equal(revision, 1);
  assert.equal(Reflect.set(capability, "action", "task-delete"), false);
});

test("a denied verdict never issues a capability", async () => {
  const { decision, capability } = await makeBoundary().authorize({ scope: scopeInput(), allowed: false });
  assert.equal(decision.outcome, "denied");
  assert.equal(capability, null);
});

test("scope mismatches throw before persistence", async () => {
  const boundary = makeBoundary();
  const { capability } = await boundary.authorize({ scope: scopeInput(), allowed: true });
  assert.ok(capability);
  const cases: Partial<AuthorizedWriteScopeInput>[] = [
    { targetEntityRef: "task/task_b" },
    { targetEntityRef: "task/task_a_suffix" },
    { repoId: "repo-2" },
    { tenantId: "tenant-b" },
    { projectId: "project-b" },
    { action: "task-delete" },
    { claimFence: "fence-b" },
    { writerEpoch: 4 },
    { actor: agentActor },
  ];
  for (const fields of cases) {
    let revision = 0;
    mismatch(() =>
      boundary.commit(capability, resourceScopeForAuthorizedWrite(scopeInput(fields)), () => {
        revision += 1;
      }),
    );
    assert.equal(revision, 0);
  }
});

test("a plain scope, frozen clone and token from another issuer all fail closed", async () => {
  const boundary = makeBoundary();
  const scope = resourceScopeForAuthorizedWrite(scopeInput());
  const { capability } = await boundary.authorize({ scope: scopeInput(), allowed: true });
  const foreign = await makeBoundary().authorize({ scope: scopeInput(), allowed: true });
  assert.ok(capability);
  assert.ok(foreign.capability);
  const clone = Object.freeze(Object.create(null, Object.getOwnPropertyDescriptors(capability)));
  let revision = 0;
  for (const candidate of [scope, clone, foreign.capability]) {
    mismatch(() =>
      Reflect.apply(boundary.commit, boundary, [
        candidate,
        scope,
        () => {
          revision += 1;
        },
      ]),
    );
  }
  assert.equal(revision, 0);
});

test("blank tenant and project fall back together and a negative epoch fails closed", () => {
  const scope = resourceScopeForAuthorizedWrite(scopeInput({ tenantId: "  ", projectId: null, writerEpoch: null }));
  assert.equal(scope.tenantId, "repo:repo-1");
  assert.equal(scope.projectId, "repo:repo-1");
  assert.equal(scope.writerEpoch, 0);
  assert.equal(scope.actorRef, actorAuthorizationRef(actor));
  mismatch(() => resourceScopeForAuthorizedWrite(scopeInput({ writerEpoch: -1 })));
});

test("action authorization target prefers a parsed entity ref, then a typed id, then the repository", () => {
  assert.equal(
    actionAuthorizationTarget({ kind: "task-amend", entityRef: "task/task_alpha", taskId: "task_other" }),
    "task/task_alpha",
  );
  assert.equal(actionAuthorizationTarget({ kind: "task-amend", taskId: "task_alpha" }), "task/task_alpha");
  assert.equal(actionAuthorizationTarget({ kind: "settings-update", taskId: "not a task" }), "settings/repository");
});
