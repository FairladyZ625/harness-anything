// harness-test-tier: fast
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  authenticateRuntimeExecutionCredential,
  issueRuntimeExecutionCredential,
  runtimeExecutionLifetimeMs,
  runtimeExecutionActor,
  verifyRuntimeExecutionPrincipal,
} from "../src/daemon-host/runtime-execution-credential.ts";
import {
  requireCurrentExecutionScope,
  requireExecutionDocumentSelection,
  requireExecutionRequestScope,
  requireExecutionActionScope,
  runtimeExecutionRoleForLaunch,
  scheduledRunIsReadOnlyScoped,
  taskExecutionSurfaces,
} from "../src/daemon-host/runtime-execution-scope.ts";
import {
  actionForDaemonMethod,
  commandClassForAction,
  daemonProtocolCommands,
} from "../src/daemon-host/protocol/daemon-protocol-commands.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { parseClientRpcResponse } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import {
  projectReadOnlyFleetOverview,
  projectReadOnlyRuntimeInstanceList,
} from "../src/daemon-host/read-only-status-projection.ts";
import { validateFleetOverview, type FleetOverviewResult } from "../src/daemon-host/fleet/fleet-overview-read.ts";
import { executeRepoAction } from "../src/daemon-host/repo-cell-action-dispatch.ts";
import { bindVerifiedExecutorClaim } from "../src/daemon-host/repo-cell-authorization.ts";
import { BuiltinPolicyAdapter } from "@harness-anything/authorization/builtin";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import {
  findPersistedRuntimeExecutionPrincipal,
  recordRuntimeExecutionPrincipal,
} from "../src/daemon-host/runtime-execution-principal-store.ts";
import { fakeKeycloak } from "./keycloak.fixtures.ts";

import { center, principal, executionLifecycle } from "./runtime-execution-credential.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("built-in execution credentials use the identity provider without a Keycloak request", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "builtin-execution-credential-"));
  try {
    const provider = new BuiltinPolicyAdapter({ userRoot });
    provider.addUser({
      username: "owner",
      personId: "person-worker",
      email: "owner@example.invalid",
      displayName: "Owner",
      password: "fixture-password",
    });
    const localCenter = {
      provider,
      url: "builtin://local",
      realm: "local",
      clientId: "harness-center",
      accessToken: provider.issueCenterToken(),
    };
    const p = principal();
    const noNetwork: typeof fetch = async () => {
      throw new Error("Built-in execution credentials must not call Keycloak");
    };
    const credential = await issueRuntimeExecutionCredential(localCenter, p, noNetwork);
    assert.match(credential, /^harness-execution-dispatch-worker:[A-Za-z0-9_-]{43}$/u);
    assert.deepEqual(await authenticateRuntimeExecutionCredential(localCenter, credential, noNetwork), p);
    await verifyRuntimeExecutionPrincipal(localCenter, p, noNetwork);
    await assert.rejects(authenticateRuntimeExecutionCredential(localCenter, `${credential}x`, noNetwork), {
      code: "execution_credential_rejected",
    });
    await assert.rejects(verifyRuntimeExecutionPrincipal(localCenter, { ...p, taskId: "other-task" }, noNetwork), {
      code: "execution_credential_rejected",
    });
    assert.equal(
      await provider.validateUserAccessToken(credential, p.personId),
      false,
      "execution credentials never become owner login sessions",
    );
    const reopened = new BuiltinPolicyAdapter({ userRoot });
    assert.deepEqual(
      await authenticateRuntimeExecutionCredential({ ...localCenter, provider: reopened }, credential, noNetwork),
      p,
      "a restarted provider authenticates the durable execution credential",
    );
    const sibling = { ...p, dispatchId: "dispatch-sibling", runtimeSessionId: "runtime-sibling" };
    const siblingCredential = await issueRuntimeExecutionCredential(localCenter, sibling, noNetwork);
    assert.deepEqual(await authenticateRuntimeExecutionCredential(localCenter, credential, noNetwork), p);
    assert.deepEqual(await authenticateRuntimeExecutionCredential(localCenter, siblingCredential, noNetwork), sibling);
    const rotated = await issueRuntimeExecutionCredential(localCenter, p, noNetwork);
    await assert.rejects(authenticateRuntimeExecutionCredential(localCenter, credential, noNetwork), {
      code: "execution_credential_rejected",
    });
    provider.removeSession(rotated);
    await assert.rejects(verifyRuntimeExecutionPrincipal(localCenter, p, noNetwork), {
      code: "execution_credential_rejected",
    });
    const expired = { ...p, dispatchId: "dispatch-expired", expiresAt: new Date(0).toISOString() };
    const expiredCredential = await issueRuntimeExecutionCredential(localCenter, expired, noNetwork);
    await assert.rejects(authenticateRuntimeExecutionCredential(localCenter, expiredCredential, noNetwork), {
      code: "execution_credential_rejected",
    });
    await assert.rejects(issueRuntimeExecutionCredential(localCenter, { ...p, personId: "other-owner" }, noNetwork), {
      code: "execution_credential_rejected",
    });
    await assert.rejects(
      issueRuntimeExecutionCredential(localCenter, { ...p, source: { kind: "node", nodeId: "edge" } }, noNetwork),
      { code: "identity_plugin_required" },
    );
  } finally {
    removeTempRepository(userRoot);
  }
});

test("unbound session credentials preserve the person, repository and live dispatch without granting a lease", async () => {
  const realm = fakeKeycloak(),
    p = { ...principal(), role: "session" as const, taskId: null, executionId: null },
    credential = await issueRuntimeExecutionCredential(center, p, realm.fetch),
    actor = runtimeExecutionActor(p);
  assert.deepEqual(await authenticateRuntimeExecutionCredential(center, credential, realm.fetch), p);
  for (const action of [{ kind: "task-create", title: "Session task" }, { kind: "runtime-spawn" }])
    assert.doesNotThrow(() => requireExecutionActionScope(p, action));
  for (const method of ["daemon.stop", "daemon.runtimeInstance.create"])
    assert.throws(() => requireExecutionRequestScope(p, method, {}), { code: "execution_credential_rejected" });
  assert.throws(
    () =>
      requireExecutionRequestScope(p, "repo.task.run", {
        repo: { repoId: "other-repository" },
        payload: { action: { kind: "task-create" } },
      }),
    { code: "execution_credential_rejected" },
  );
  let liveness = "live",
    dispatchId = p.dispatchId;
  const projection = {
    readDispatchLifecycle(query) {
      return executionLifecycle(this, query);
    },
    readRuntimeSession: () => ({ liveness, outcome: null, taskBindings: [] }),
    readRuntimeDispatch: () => ({ actor, source: p.source, payload: { dispatchId } }),
  } as never;
  const input = {
    action: { kind: "task-create", title: "Session task", executor: actor.executor },
    binding: { actor, source: p.source, executionPrincipal: p },
    projection,
    now: new Date().toISOString(),
  };
  assert.deepEqual(bindVerifiedExecutorClaim(input).binding.actor, actor);
  assert.throws(
    () =>
      bindVerifiedExecutorClaim({
        ...input,
        action: {
          ...input.action,
          executor: { kind: "agent", id: "runtime-session:other" },
        },
      }),
    { code: "executor_binding_invalid" },
  );
  dispatchId = "superseding-dispatch";
  assert.throws(() => requireCurrentExecutionScope(input), { code: "execution_credential_rejected" });
  dispatchId = p.dispatchId;
  liveness = "exited";
  assert.throws(() => requireCurrentExecutionScope(input), { code: "execution_credential_rejected" });
  liveness = "live";
  assert.throws(
    () => requireCurrentExecutionScope({ ...input, now: new Date(Date.parse(p.expiresAt) + 1).toISOString() }),
    { code: "execution_credential_rejected" },
  );
  await assert.rejects(
    authenticateRuntimeExecutionCredential(
      center,
      await issueRuntimeExecutionCredential(
        center,
        { ...p, dispatchId: "invalid-bound-session", taskId: "task-one" },
        realm.fetch,
      ),
      realm.fetch,
    ),
    { code: "execution_credential_rejected" },
  );
});

test("a read-only ceiling narrows only a taskless session execution role", () => {
  assert.equal(runtimeExecutionRoleForLaunch({ taskId: null, role: "session", readOnlyCeiling: true }), "read-only");
  assert.equal(runtimeExecutionRoleForLaunch({ taskId: null, role: "session", readOnlyCeiling: false }), "session");
  assert.equal(
    runtimeExecutionRoleForLaunch({ taskId: "task-worker", role: "implementation", readOnlyCeiling: true }),
    "implementation",
  );
});

test("signed execution capability token authenticates locally without Keycloak HTTP calls and rejects tampering, expiry, and revocation", async () => {
  let httpCalls = 0;
  let allowRevocationPersistence = false;
  const persistedClients: Record<string, unknown>[] = [];
  const countingFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (allowRevocationPersistence && url.pathname.endsWith("/admin/realms/harness/clients")) {
      if (method === "GET") return Response.json(persistedClients);
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        persistedClients.push({ id: "revoked-1", ...body });
        return new Response(null, { status: 201 });
      }
    }
    httpCalls += 1;
    throw new Error("Local signed capability token verification must not call Keycloak");
  };
  const provider = new KeycloakPolicyAdapter(
      { url: center.url, realm: center.realm, resourceServerClientId: center.clientId },
      countingFetch,
    ),
    localCenter = { ...center, provider },
    p = { ...principal(), surfaces: ["harness/skills/test-isolation/**"] },
    credential = await issueRuntimeExecutionCredential(localCenter, p, countingFetch);
  assert.deepEqual(await authenticateRuntimeExecutionCredential(localCenter, credential, countingFetch), p);
  assert.equal(httpCalls, 0, "local capability token issuance and RPC authentication make zero Keycloak HTTP calls");
  // Tampering with the Ed25519 signature or payload must fail closed as authentication failure.
  await assert.rejects(
    authenticateRuntimeExecutionCredential(
      localCenter,
      credential.slice(0, -1) + (credential.endsWith("A") ? "B" : "A"),
      countingFetch,
    ),
    {
      code: "execution_credential_rejected",
      message: /Execution credential authentication was rejected for .*dispatch-worker\./u,
    },
  );
  // Expired capability token fails closed with exact expiry diagnostic.
  const expiredPrincipal = {
      ...p,
      dispatchId: "dispatch-expired-cap",
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    },
    expiredCredential = await issueRuntimeExecutionCredential(localCenter, expiredPrincipal, countingFetch);
  await assert.rejects(authenticateRuntimeExecutionCredential(localCenter, expiredCredential, countingFetch), {
    code: "execution_credential_rejected",
    message: /Execution credential for implementation dispatch dispatch-expired-cap expired at .*20\d\d-/u,
  });
  // Explicit revocation persists a disabled tombstone and rejects the unexpired capability token locally.
  allowRevocationPersistence = true;
  await provider.revokeExecutionCredential("center-token", p.dispatchId);
  allowRevocationPersistence = false;
  assert.equal(persistedClients.length, 1);
  assert.equal(persistedClients[0]?.enabled, false);
  await assert.rejects(verifyRuntimeExecutionPrincipal(localCenter, p, countingFetch), {
    code: "execution_credential_rejected",
    message: /Execution credential is revoked\..*submitted.*CEO.*sync.*return/u,
  });
  await assert.rejects(authenticateRuntimeExecutionCredential(localCenter, credential, countingFetch), {
    code: "execution_credential_rejected",
    message: /Execution credential is revoked\..*submitted.*CEO.*sync.*return/u,
  });
  assert.equal(httpCalls, 0);
});

test("execution requests exclude other tasks, repos, controls, and human consent", () => {
  const p = principal();
  const request = (kind: string, overrides = {}) =>
    requireExecutionRequestScope(p, kind === "task-push" ? "repo.task.run" : "repo.task.read", {
      repo: { repoId: p.repoId },
      payload: { action: { kind, taskId: p.taskId, ...overrides } },
    });
  assert.doesNotThrow(() => request("task-show"));
  assert.doesNotThrow(() => request("task-read-set"));
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "task-submit", taskId: p.taskId }));
  assert.throws(() => requireExecutionActionScope(p, { kind: "task-complete", taskId: p.taskId }), {
    code: "execution_credential_rejected",
  });
  assert.throws(() => requireExecutionActionScope(p, { kind: "task-submit", taskId: "task-other" }), {
    code: "execution_credential_rejected",
  });
  assert.doesNotThrow(() => request("task-push"));
  for (const kind of ["task-review-consent", "people-delegate", "task-review-execution"])
    assert.throws(() => request(kind));
  assert.doesNotThrow(() => request("task-show", { taskId: "task-other" }));
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "task-progress-append", taskId: p.taskId }));
  assert.throws(() => requireExecutionActionScope(p, { kind: "task-progress-append", taskId: "task-other" }), {
    code: "execution_credential_rejected",
  });
  assert.throws(() => requireExecutionActionScope(p, { kind: "settings-update" }), {
    code: "execution_credential_rejected",
  });
  assert.throws(() => requireExecutionRequestScope(p, "daemon.stop", {}));
  assert.throws(() =>
    requireExecutionRequestScope(p, "repo.task.read", {
      repo: { repoId: "other" },
      payload: { action: { kind: "task-show", taskId: p.taskId } },
    }),
  );
});

test("only an implementation dispatch can escalate its own task", () => {
  const p = principal(),
    action = { kind: "task-escalate", taskId: p.taskId };
  assert.doesNotThrow(() => requireExecutionActionScope(p, action));
  assert.throws(() => requireExecutionActionScope(p, { ...action, taskId: "task-other" }), {
    code: "execution_credential_rejected",
  });
  assert.throws(() => requireExecutionActionScope({ ...p, role: "reviewer" }, action), {
    code: "execution_credential_rejected",
  });
  assert.throws(() => requireExecutionActionScope({ ...p, role: "read-only", taskId: null }, action), {
    code: "execution_credential_rejected",
  });
});

test("execution credentials resolve GUI spawn through its declared runtime-spawn scope", () => {
  const p = principal(),
    request = (taskId: string) =>
      requireExecutionRequestScope(p, "repo.agentRuntime.spawn", {
        repo: { repoId: p.repoId },
        payload: { runtimeInstanceId: "does-not-exist", taskId, dispatchKey: "spawn-scope-test" },
      }),
    action = actionForDaemonMethod("repo.agentRuntime.spawn", {
      runtimeInstanceId: "does-not-exist",
      taskId: p.taskId,
      dispatchKey: "spawn-scope-test",
    });
  assert.equal(action.kind, "runtime-spawn");
  assert.equal(commandClassForAction(action.kind), "repo-write");
  assert.doesNotThrow(() => request(p.taskId));
  assert.throws(() => request("task-other"), { code: "execution_credential_rejected" });
});

test("credential-bearing GUI spawn reaches runtime instance validation", async () => {
  const worker = principal(),
    missingInstance = Object.assign(new Error("Runtime instance does not exist."), {
      code: "runtime_instance_not_found",
    }),
    host = {
      spawnRuntime: async (_repoId: string, _payload: object, auth: { executionPrincipal?: typeof worker }) => {
        assert.equal(auth.executionPrincipal, worker);
        throw missingInstance;
      },
    },
    server = createJsonRpcProtocolServer({
      host: host as never,
      build: daemonBuildStamp(),
      authContext: { transportKind: "unix-socket" },
      emit: async () => undefined,
      executionPrincipal: async (_credential, method, params) => {
        requireExecutionRequestScope(worker, method, params);
        return worker;
      },
    });
  try {
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "protocol.hello",
      params: {
        protocolVersion: currentDaemonProtocolVersion,
        buildCommit: daemonBuildStamp().commit,
        executionCredential: "test-credential",
      },
    });
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "repo.agentRuntime.spawn",
      params: {
        repo: { repoId: worker.repoId },
        payload: {
          runtimeInstanceId: "does-not-exist",
          cwd: { scope: "repo-root" },
          prompt: "x",
          taskId: worker.taskId,
          dispatchKey: "spawn-scope-test",
        },
      },
    });
    assert.ok(response && !Array.isArray(response) && "result" in response);
    if (response && !Array.isArray(response) && "result" in response)
      assert.equal((response.result as { readonly code?: string }).code, "runtime_instance_not_found");
  } finally {
    server.close();
  }
});

test("a task-bound worker may select its own package paths for doc submit", () => {
  const p = principal(),
    paths = (values: readonly unknown[]) => ({ kind: "doc-submit", paths: values });
  // The request entry holds no projection, so a path selection is admitted here and the package
  // owner is proved in runDocAction against the projection.
  assert.doesNotThrow(() => requireExecutionActionScope(p, paths(["harness/tasks/task-worker-own/artifacts/a.md"])));
  assert.doesNotThrow(() =>
    requireExecutionRequestScope(p, "repo.task.run", {
      repo: { repoId: p.repoId },
      payload: { action: paths([`tasks/${p.taskId}-own/artifacts/a.md`]) },
    }),
  );
  // A scopeless sweep, a reviewer, and every other path-less write stay refused.
  assert.throws(() => requireExecutionActionScope(p, paths([])), { code: "execution_credential_rejected" });
  assert.throws(() => requireExecutionActionScope(p, { kind: "doc-submit", paths: [1] }), {
    code: "execution_credential_rejected",
  });
  assert.throws(() => requireExecutionActionScope({ ...p, role: "reviewer" }, paths(["tasks/task-worker/a.md"])), {
    code: "execution_credential_rejected",
  });
  assert.throws(() => requireExecutionActionScope(p, { kind: "doc-submit", taskId: "task-other" }), {
    code: "execution_credential_rejected",
  });
});

test("CEO-declared document surfaces admit only named materialize paths and cannot be self-amended", () => {
  const p = { ...principal(), surfaces: ["harness/skills/test-isolation/**"] };
  assert.doesNotThrow(() =>
    requireExecutionActionScope(p, {
      kind: "doc-materialize",
      paths: ["harness/skills/test-isolation/dispatch-isolated-test.mjs"],
    }),
  );
  assert.doesNotThrow(() =>
    requireExecutionActionScope(p, {
      kind: "doc-submit",
      paths: ["harness/skills/test-isolation/dispatch-isolated-test.mjs"],
    }),
  );
  const resolve = (value: string) => ({ path: value.replace(/^harness\//u, ""), taskId: null });
  assert.throws(
    () =>
      requireExecutionDocumentSelection(
        { ...p, surfaces: ["harness/skills/test-isolation/"] },
        ["harness/skills/test-isolation/dispatch-isolated-test.mjs"],
        resolve,
      ),
    /invalid document path segment/u,
  );
  assert.doesNotThrow(() =>
    requireExecutionDocumentSelection(p, ["harness/skills/test-isolation/dispatch-isolated-test.mjs"], (value) => ({
      path: value.replace(/^harness\//u, ""),
      taskId: null,
    })),
  );
  assert.throws(
    () =>
      requireExecutionDocumentSelection(p, ["harness/skills/gui-e2e/SKILL.md"], (value) => ({
        path: value.replace(/^harness\//u, ""),
        taskId: null,
      })),
    { code: "execution_credential_rejected" },
  );
  assert.throws(
    () =>
      requireExecutionDocumentSelection(p, ["harness/tasks/task-other-plan/task_plan.md"], () => ({
        path: "tasks/task-other-plan/task_plan.md",
        taskId: "task-other",
      })),
    { code: "execution_credential_rejected" },
  );
  assert.throws(
    () =>
      requireExecutionDocumentSelection(
        { ...p, surfaces: ["harness/tasks/**"] },
        ["harness/tasks/task-not-in-projection/task_plan.md"],
        (value) => ({ path: value.replace(/^harness\//u, ""), taskId: null }),
      ),
    { code: "execution_credential_rejected" },
  );
  assert.throws(() => requireExecutionActionScope(p, { kind: "doc-materialize", paths: [], all: true }), {
    code: "execution_credential_rejected",
  });
  assert.throws(
    () =>
      requireExecutionDocumentSelection(
        principal(),
        ["harness/skills/test-isolation/dispatch-isolated-test.mjs"],
        resolve,
      ),
    { code: "execution_credential_rejected" },
  );
  assert.throws(
    () =>
      requireExecutionActionScope(p, {
        kind: "task-amend",
        taskId: p.taskId,
        patches: [{ field: "surfaces", value: "[]" }],
      }),
    { code: "execution_credential_rejected" },
  );
});

test("only implementation credentials inherit task-declared surfaces", () => {
  const task = {
    metadata: { surfaces: ["harness/skills/test-isolation/**"] },
  } as never;
  assert.deepEqual(taskExecutionSurfaces(task, "implementation"), ["harness/skills/test-isolation/**"]);
  assert.deepEqual(taskExecutionSurfaces(task, "reviewer"), []);
  assert.deepEqual(taskExecutionSurfaces(task, "read-only"), []);
});

test("task identity may request its own task scope but cannot decide or administer permissions", () => {
  const p = principal(),
    params = {
      operation: "permission-request-create",
      repoId: p.repoId,
      resource: `${p.repoId}:task/${p.taskId}`,
      groupId: "viewer",
    };
  assert.doesNotThrow(() => requireExecutionRequestScope(p, "daemon.rbac.manage", params));
  for (const extra of [
    { repoId: "another" },
    { resource: p.repoId },
    { resource: `${p.repoId}:task/another` },
    { personId: "another" },
    { operation: "permission-request-decide" },
    { operation: "grant" },
    { operation: "permission-request-list" },
    { operation: "device-resume" },
    { mode: "external" },
  ])
    assert.throws(() => requireExecutionRequestScope(p, "daemon.rbac.manage", { ...params, ...extra }), {
      code: "execution_credential_rejected",
    });
});

test("execution credentials allow repository settings and repository-wide decision reads", () => {
  const p = { ...principal(), role: "reviewer" as const, reviewDecisionId: "dec_bound" };
  assert.doesNotThrow(() =>
    requireExecutionRequestScope(p, "repo.settings.read", { repo: { repoId: p.repoId }, payload: {} }),
  );
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "decision-show", decisionId: "dec_bound" }));
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "decision-show", decisionId: "dec_other" }));
  assert.throws(() => requireExecutionActionScope(p, { kind: "settings-update" }), {
    code: "execution_credential_rejected",
  });
  assert.doesNotThrow(
    () =>
      requireExecutionActionScope(
        { ...p, reviewDecisionId: undefined },
        { kind: "decision-show", decisionId: "dec_bound" },
      ),
    {},
  );
});

test("reviewer task reads are repository-wide", () => {
  const p = { ...principal(), role: "reviewer" as const, reviewTaskId: "task-reviewed" };
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "task-show", taskId: "task-reviewed" }));
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "task-read-set", taskId: "task-reviewed" }));
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "task-show", taskId: p.taskId }));
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "task-show", taskId: "task-other" }));
});

test("reviewer cannot reach the delivery write family on its reviewed task", () => {
  const p = { ...principal(), role: "reviewer" as const };
  assert.throws(() => requireExecutionActionScope(p, { kind: "task-push", taskId: p.taskId }), {
    code: "execution_credential_rejected",
  });
});

test("the writer accepts only the decision bound to a live decision-review dispatch", () => {
  const p = { ...principal(), role: "reviewer" as const, reviewDecisionId: "dec_bound" },
    actor = {
      principal: { personId: p.personId },
      executor: { kind: "agent" as const, id: `runtime-session:${p.runtimeSessionId}` },
    },
    input = {
      action: { kind: "decision-show", decisionId: "dec_bound" },
      binding: { executionPrincipal: p, actor, source: "local" as const },
      now: new Date().toISOString(),
      projection: {
        read: () => ({ snapshot: { executions: [] } }),
        readDispatchLifecycle(query) {
          return executionLifecycle(this, query);
        },
        readRuntimeSession: () => ({
          liveness: "live",
          outcome: null,
          taskBindings: [{ taskId: p.taskId, executionId: p.executionId }],
        }),
        readRuntimeDispatch: () => ({
          actor,
          source: "local",
          payload: {
            dispatchId: p.dispatchId,
            role: "reviewer",
            reviewTarget: { kind: "decision", decisionId: "dec_bound" },
          },
        }),
        currentLease: () => null,
      } as never,
    };
  assert.doesNotThrow(() => requireCurrentExecutionScope(input));
  assert.doesNotThrow(() =>
    requireExecutionRequestScope(p, "repo.task.read", {
      repo: { repoId: p.repoId },
      payload: { action: { kind: "decision-show", decisionId: "dec_bound" } },
    }),
  );
  assert.doesNotThrow(
    () =>
      requireExecutionRequestScope(p, "repo.task.read", {
        repo: { repoId: p.repoId },
        payload: { action: { kind: "decision-show", decisionId: "dec_other" } },
      }),
    {},
  );
  assert.doesNotThrow(
    () => requireCurrentExecutionScope({ ...input, action: { kind: "decision-show", decisionId: "dec_other" } }),
    {},
  );
  assert.doesNotThrow(
    () =>
      requireCurrentExecutionScope({
        ...input,
        binding: { ...input.binding, executionPrincipal: { ...p, reviewDecisionId: "dec_other" } },
      }),
    {},
  );
});

test("the writer rejects expired credentials and stopped or superseded dispatches without lease coupling", () => {
  const p = principal(),
    actor = {
      principal: { personId: p.personId },
      executor: { kind: "agent" as const, id: `runtime-session:${p.runtimeSessionId}` },
    };
  let liveness = "live",
    leaseActor = actor,
    dispatchId = p.dispatchId;
  const input = {
    action: { kind: "task-progress-append", taskId: p.taskId },
    binding: { executionPrincipal: p, actor, source: "local" as const },
    now: new Date().toISOString(),
    projection: {
      readDispatchLifecycle(query) {
        return executionLifecycle(this, query);
      },
      readRuntimeSession: () => ({
        liveness,
        outcome: null,
        taskBindings: [{ taskId: p.taskId, executionId: p.executionId }],
      }),
      readRuntimeDispatch: () => ({ actor, source: "local", payload: { dispatchId } }),
      currentLease: () => ({ phase: "held", actor: leaseActor, executionId: p.executionId, source: "local" }),
    } as never,
  };
  assert.doesNotThrow(() => requireCurrentExecutionScope(input));
  liveness = "exited";
  assert.throws(() => requireCurrentExecutionScope(input), { code: "execution_credential_rejected" });
  liveness = "live";
  dispatchId = "replacement";
  assert.throws(() => requireCurrentExecutionScope(input), { code: "execution_credential_rejected" });
  dispatchId = p.dispatchId;
  leaseActor = { ...actor, executor: { kind: "agent", id: "runtime-session:replacement" } };
  assert.doesNotThrow(() => requireCurrentExecutionScope(input));
  leaseActor = actor;
  assert.throws(
    () => requireCurrentExecutionScope({ ...input, now: new Date(Date.parse(p.expiresAt) + 1).toISOString() }),
    { code: "execution_credential_rejected" },
  );
});

test("a live worker may publish and read CI after submission releases the lease", () => {
  const p = principal();
  let liveness = "live";
  const actor = {
      principal: { personId: p.personId },
      executor: { kind: "agent" as const, id: `runtime-session:${p.runtimeSessionId}` },
    },
    action = {
      kind: "task-push",
      taskId: p.taskId,
      executor: actor.executor,
    },
    projection = {
      read: () => ({
        snapshot: {
          task: { status: "in_review", currentNode: "review" },
          executions: [{ executionId: p.executionId, state: "submitted", submission: { commitSha: "a".repeat(40) } }],
        },
      }),
      readDispatchLifecycle(query) {
        return executionLifecycle(this, query);
      },
      readRuntimeSession: () => ({
        liveness,
        outcome: null,
        taskBindings: [{ taskId: p.taskId, executionId: p.executionId }],
      }),
      readRuntimeDispatch: () => ({ actor, source: "local", payload: { dispatchId: p.dispatchId } }),
      currentLease: () => null,
    } as never,
    input = {
      action,
      binding: { executionPrincipal: p, actor, source: "local" as const },
      projection,
      now: new Date().toISOString(),
    };
  assert.doesNotThrow(() => requireCurrentExecutionScope(input));
  assert.doesNotThrow(() => bindVerifiedExecutorClaim(input));
  assert.doesNotThrow(
    () => requireCurrentExecutionScope({ ...input, action: { kind: "task-progress-append", taskId: p.taskId } }),
    {},
  );
  liveness = "exited";
  assert.throws(() => requireCurrentExecutionScope(input), { code: "execution_credential_rejected" });
  assert.throws(() => bindVerifiedExecutorClaim(input), { code: "execution_credential_rejected" });
  assert.throws(() => bindVerifiedExecutorClaim({ ...input, action: { ...action, taskId: "task-other" } }), {
    code: "execution_credential_rejected",
  });
});

test("the submitting worker may push and amend its current cut after a successful runtime exits", () => {
  const p = principal(),
    actor = {
      principal: { personId: p.personId },
      executor: { kind: "agent" as const, id: `runtime-session:${p.runtimeSessionId}` },
    },
    amend = {
      kind: "task-submit",
      taskId: p.taskId,
      executionId: p.executionId,
      amend: true,
      executor: actor.executor,
    },
    implicitAmend = {
      kind: "task-submit",
      taskId: p.taskId,
      amend: true,
      executor: actor.executor,
    },
    push = { kind: "task-push", taskId: p.taskId, executionId: p.executionId, executor: actor.executor },
    projection = {
      read: () => ({
        snapshot: {
          task: { status: "in_review", currentNode: "review" },
          executions: [{ executionId: p.executionId, state: "submitted", submission: { commitSha: "a".repeat(40) } }],
        },
      }),
      readDispatchLifecycle(query) {
        return executionLifecycle(this, query);
      },
      readRuntimeSession: () => ({
        liveness: "exited",
        outcome: "succeeded",
        taskBindings: [{ taskId: p.taskId, executionId: p.executionId }],
      }),
      readRuntimeDispatch: () => ({ actor, source: "local", payload: { dispatchId: p.dispatchId } }),
      currentLease: () => null,
    } as never,
    binding = { executionPrincipal: p, actor, source: "local" as const };
  for (const action of [push, amend, implicitAmend]) {
    assert.doesNotThrow(() =>
      requireCurrentExecutionScope({ action, binding, projection, now: new Date().toISOString() }),
    );
    assert.doesNotThrow(() =>
      bindVerifiedExecutorClaim({ action, binding, projection, now: new Date().toISOString() }),
    );
  }
  assert.throws(
    () =>
      requireCurrentExecutionScope({
        action: { ...amend, executionId: "execution-other" },
        binding,
        projection,
        now: new Date().toISOString(),
      }),
    { code: "execution_credential_rejected" },
  );
  const failedSessionProjection = {
    ...projection,
    readDispatchLifecycle(query) {
      return executionLifecycle(this, query);
    },
    readRuntimeSession: () => ({
      liveness: "exited",
      outcome: "failed",
      taskBindings: [{ taskId: p.taskId, executionId: p.executionId }],
    }),
  } as never;
  assert.throws(
    () =>
      requireCurrentExecutionScope({
        action: amend,
        binding,
        projection: failedSessionProjection,
        now: new Date().toISOString(),
      }),
    { code: "execution_credential_rejected" },
  );
});

test("queued node executions recheck current Keycloak node ownership", async () => {
  const realm = fakeKeycloak(),
    centerWithProvider = {
      ...center,
      provider: new KeycloakPolicyAdapter(
        { url: center.url, realm: center.realm, resourceServerClientId: center.clientId },
        realm.fetch,
      ),
    };
  realm.node("edge-one", "person-worker");
  const p = { ...principal(), source: { kind: "node" as const, nodeId: "edge-one" } };
  await issueRuntimeExecutionCredential(centerWithProvider, p, realm.fetch);
  await verifyRuntimeExecutionPrincipal(centerWithProvider, p, realm.fetch);
  realm.node("edge-one", "person-other");
  await assert.rejects(verifyRuntimeExecutionPrincipal(centerWithProvider, p, realm.fetch), {
    code: "execution_credential_rejected",
  });
});

test("edge settlement accepts released or expired leases but rejects cancellation and a foreign source", () => {
  const source = { kind: "node" as const, nodeId: "edge-one" };
  const p = { ...principal(), source },
    actor = { principal: { personId: p.personId }, executor: null };
  let outcome: string | null = null,
    phase = "held",
    submitted = false;
  const input = {
    action: {
      kind: "runtime-run",
      executionRuntimeIngress: {
        kind: "event",
        type: "runtime_session_outcome_observed",
        payload: { runtimeSessionId: p.runtimeSessionId, taskId: p.taskId, executionId: p.executionId },
      },
    },
    binding: { executionPrincipal: p, actor, source },
    now: new Date().toISOString(),
    projection: {
      readDispatchLifecycle(query) {
        return executionLifecycle(this, query);
      },
      readRuntimeSession: () => ({
        liveness: "exited",
        outcome,
        taskBindings: [{ taskId: p.taskId, executionId: p.executionId }],
      }),
      readRuntimeDispatch: () => ({ actor, source, payload: { dispatchId: p.dispatchId } }),
      currentLease: () => (phase === "held" ? { phase, actor, source, executionId: p.executionId } : null),
      read: () => ({
        snapshot: {
          lease: { phase, actor, source, executionId: p.executionId },
          executions: submitted ? [{ executionId: p.executionId, submission: {} }] : [],
        },
      }),
    } as never,
  };
  assert.doesNotThrow(() => requireCurrentExecutionScope(input));
  phase = "released";
  assert.doesNotThrow(() => requireCurrentExecutionScope(input));
  phase = "expired";
  assert.doesNotThrow(() => requireCurrentExecutionScope(input));
  submitted = true;
  assert.doesNotThrow(() => requireCurrentExecutionScope(input));
  assert.throws(
    () =>
      requireCurrentExecutionScope({
        ...input,
        binding: { ...input.binding, source: { kind: "node", nodeId: "edge-two" } },
      }),
    { code: "execution_credential_rejected" },
  );
  outcome = "cancelled";
  assert.throws(() => requireCurrentExecutionScope(input), { code: "execution_credential_rejected" });
});

test("stale reviewer can retire only its own failed or cancelled dispatch without business access", () => {
  const p = { ...principal(), role: "reviewer" as const, source: { kind: "node" as const, nodeId: "edge-one" } },
    actor = { principal: { personId: p.personId }, executor: null };
  let outcome: string | null = null;
  const input = {
    binding: { executionPrincipal: p, actor, source: p.source },
    now: new Date().toISOString(),
    projection: {
      readDispatchLifecycle(query) {
        return executionLifecycle(this, query);
      },
      readRuntimeSession: () => ({
        liveness: "active",
        outcome,
        taskBindings: [{ taskId: p.taskId, executionId: p.executionId }],
      }),
      readRuntimeDispatch: () => ({
        actor,
        source: p.source,
        payload: {
          dispatchId: p.dispatchId,
          role: "reviewer",
          reviewTarget: { kind: "task", taskId: p.taskId, executionId: p.executionId, digest: "old-cut" },
        },
      }),
      read: () => ({ snapshot: { executions: [{ executionId: p.executionId, submission: {} }] } }),
    } as never,
  };
  const event = (type: string, value?: string) => ({
    kind: "runtime-run",
    executionRuntimeIngress: {
      kind: "event",
      type,
      payload: { runtimeSessionId: p.runtimeSessionId, ...(value ? { outcome: value } : {}) },
    },
  });
  for (const action of [
    { kind: "task-show", taskId: p.taskId },
    { kind: "task-review-execution", taskId: p.taskId },
    {
      kind: "runtime-run",
      executionRuntimeIngress: { kind: "archive", archive: { runtimeSessionId: p.runtimeSessionId } },
    },
    event("runtime_session_outcome_observed", "succeeded"),
    event("runtime_session_outcome_observed", "unknown"),
  ])
    assert.throws(() => requireCurrentExecutionScope({ ...input, action }), { code: "execution_credential_rejected" });
  for (const action of [
    event("runtime_session_exited"),
    event("runtime_session_outcome_observed", "failed"),
    event("runtime_session_outcome_observed", "cancelled"),
  ]) {
    assert.doesNotThrow(() => requireCurrentExecutionScope({ ...input, action }));
    assert.throws(
      () =>
        requireCurrentExecutionScope({
          ...input,
          action,
          binding: { ...input.binding, source: { kind: "node", nodeId: "edge-two" } },
        }),
      { code: "execution_credential_rejected" },
    );
    assert.throws(() => requireCurrentExecutionScope({ ...input, action, now: p.expiresAt }), {
      code: "execution_credential_rejected",
    });
  }
  outcome = "cancelled";
  assert.doesNotThrow(() => requireCurrentExecutionScope({ ...input, action: event("runtime_session_exited") }));
  assert.doesNotThrow(() =>
    requireCurrentExecutionScope({ ...input, action: event("runtime_session_outcome_observed", "cancelled") }),
  );
  assert.throws(
    () => requireCurrentExecutionScope({ ...input, action: event("runtime_session_outcome_observed", "succeeded") }),
    { code: "execution_credential_rejected" },
  );
});

test("execution event list permits repository reads without widening task or write scope", () => {
  for (const role of ["implementation", "reviewer"] as const) {
    for (const source of ["local", { kind: "node", nodeId: "edge-one" }] as const) {
      const p = { ...principal(), role, source };
      const request = (repoId: string, action: object) =>
        requireExecutionRequestScope(p, "repo.task.read", { repo: { repoId }, payload: { action } });
      assert.doesNotThrow(() =>
        request(p.repoId, {
          kind: "event-list",
          type: "runtime_session_outcome_observed",
          before: "2026-10-09T06:06:00Z",
          limit: 100,
        }),
      );
      assert.throws(() => request("other-repo", { kind: "event-list" }), { code: "execution_credential_rejected" });
      for (const action of [{ kind: "task-progress-append", taskId: "other-task" }])
        assert.throws(() => requireExecutionActionScope(p, action), { code: "execution_credential_rejected" });
      for (const action of [{ kind: "relation-relate", taskId: p.taskId }])
        assert.throws(() => requireExecutionActionScope(p, action), { code: "execution_credential_rejected" });
      for (const action of [
        { kind: "event-show", opId: "other-event" },
        { kind: "task-show", taskId: "other-task" },
      ])
        assert.doesNotThrow(() => requireExecutionActionScope(p, action));
    }
  }
});

test("reviewer frozen document requests use a path without granting catalog reads", () => {
  const p = { ...principal(), role: "reviewer" as const };
  const action = { kind: "doc-show", path: "tasks/task-worker/artifacts/report.md", raw: true };
  assert.doesNotThrow(() =>
    requireExecutionRequestScope(p, "repo.task.read", {
      repo: { repoId: p.repoId },
      payload: { action },
    }),
  );
  for (const allowed of [
    { ...action, taskId: "task-other" },
    { ...action, paths: [action.path] },
    { ...action, all: true },
    { ...action, executionId: "execution-other" },
    { kind: "preset-list" },
  ])
    assert.doesNotThrow(() => requireExecutionActionScope(p, allowed));
});

test("implementers read the preset catalog and their own documents without gaining writes (dec_9DFDC635180975FDFC0CDB33D7)", () => {
  const p = principal();
  const request = (method: string, payload: object, repoId = p.repoId) =>
    requireExecutionRequestScope(p, method, { repo: { repoId }, payload });
  for (const [method, payload] of [
    ["repo.preset.list", { verticalId: "software/coding" }],
    ["repo.preset.inspect", { presetId: "standard-task", verticalId: "software/coding" }],
    ["repo.vertical.validate", { verticalSource: "verticals/ai4s" }],
    ["repo.vertical.simulate", { verticalSource: "verticals/ai4s" }],
    ["repo.preset.check", { presetId: "standard-task" }],
    ["repo.preset.audit", {}],
    ["repo.template.list", {}],
    ["repo.script.list", {}],
  ] as const)
    assert.doesNotThrow(() => request(method, payload));
  assert.doesNotThrow(() =>
    request("repo.task.read", { action: { kind: "doc-show", path: "tasks/task-worker/artifacts/report.md" } }),
  );
  // Catalog reads stay inside the dispatch's repository and away from the write lifecycle.
  assert.throws(() => request("repo.preset.list", {}, "other-repo"), { code: "execution_credential_rejected" });
  for (const action of [
    { kind: "preset-install", packageSource: "pkg" },
    { kind: "preset-seed" },
    { kind: "script-run", scriptId: "vertical:a:b" },
    { kind: "task-create", title: "x" },
  ])
    assert.throws(() => requireExecutionActionScope(p, action), { code: "execution_credential_rejected" });
  assert.doesNotThrow(() =>
    requireExecutionActionScope(p, { kind: "doc-show", path: "tasks/other/x.md", taskId: "task-other" }),
  );
  assert.throws(() => requireExecutionActionScope(p, { kind: "task-progress-append", taskId: "task-other" }), {
    code: "execution_credential_rejected",
  });
});

const readOnlyPrincipal = () => ({
  personId: "person-ask",
  repoId: "repo",
  runtimeSessionId: "runtime-ask",
  dispatchId: "dispatch-ask",
  taskId: null,
  executionId: null,
  role: "read-only" as const,
  source: "local" as const,
  expiresAt: new Date(Date.now() + runtimeExecutionLifetimeMs - 1000).toISOString(),
});

test("a read-only dispatch principal authenticates with a null task lease", async () => {
  const realm = fakeKeycloak(),
    p = readOnlyPrincipal(),
    credential = await issueRuntimeExecutionCredential(center, p, realm.fetch);
  assert.deepEqual(await authenticateRuntimeExecutionCredential(center, credential, realm.fetch), p);
  // The null-task invariant is part of validity: a read-only label over a task lease, or a
  // lease-less implementation label, is not a shape the center ever answers for.
  await assert.rejects(
    authenticateRuntimeExecutionCredential(
      center,
      await issueRuntimeExecutionCredential(
        center,
        { ...p, dispatchId: "dispatch-smuggled", taskId: "task-smuggled" } as never,
        realm.fetch,
      ),
      realm.fetch,
    ),
    { code: "execution_credential_rejected" },
  );
});

test("the read-only dispatch admits only its allowlisted ledger queries and no writes", () => {
  const p = readOnlyPrincipal();
  for (const kind of [
    "work-list",
    "work-show",
    "task-list",
    "task-show",
    "agenda",
    "runtime-status",
    "schedule-list",
    "schedule-runs",
    "fleet-overview-read",
    "schedule-reckon",
  ])
    assert.doesNotThrow(() => requireExecutionActionScope(p, { kind }));
  // Methods with their own server branch (agenda, the runtime overview) resolve through the
  // protocol registry in the request precheck — the entry that broke the allowlisted CLI reads.
  for (const method of ["repo.agenda.read", "repo.agentRuntime.overview"])
    assert.doesNotThrow(() => requireExecutionRequestScope(p, method, { repo: { repoId: p.repoId }, payload: {} }));
  for (const action of [
    { kind: "decision-show", decisionId: "dec_any" },
    { kind: "doc-show", path: "tasks/x/y.md" },
    { kind: "event-list" },
    { kind: "task-create", title: "x" },
    { kind: "task-complete", taskId: "task-any" },
    { kind: "task-progress-append", taskId: "task-any" },
    { kind: "runtime-steer", runtimeSessionId: "runtime-any" },
    { kind: "settings-update" },
  ])
    assert.throws(() => requireExecutionActionScope(p, action as never), {
      code: "execution_credential_rejected",
      message: /allowlisted ledger queries/u,
    });
  assert.throws(() => requireExecutionActionScope(p, { kind: "task-ci", taskId: "task-any" } as never), {
    code: "unsupported_command",
  });
  assert.throws(
    () => requireExecutionRequestScope(p, "repo.settings.read", { repo: { repoId: p.repoId }, payload: {} }),
    { code: "execution_credential_rejected", message: /allowlisted ledger queries/u },
  );
  // The command-run recheck decides by the same allowlist: allowlisted query-only reads pass
  // (a taskless principal has no lease coupling); everything else fails there too.
  assert.doesNotThrow(() =>
    requireCurrentExecutionScope({
      action: { kind: "work-list" },
      binding: {
        executionPrincipal: p,
        actor: { principal: { personId: p.personId }, executor: null },
        source: "local",
      },
      projection: {} as never,
      now: new Date().toISOString(),
    }),
  );
  assert.throws(
    () =>
      requireCurrentExecutionScope({
        action: { kind: "task-progress-append", taskId: "task-any" },
        binding: {
          executionPrincipal: p,
          actor: { principal: { personId: p.personId }, executor: null },
          source: "local",
        },
        projection: {} as never,
        now: new Date().toISOString(),
      }),
    { code: "execution_credential_rejected", message: /allowlisted ledger queries/u },
  );
});

test("a scheduled detect run launched read-only is issued the read-only role; other schedules keep session", () => {
  const issue = (mode: "detect" | "remediate", permission: string | undefined) =>
    runtimeExecutionRoleForLaunch({
      taskId: null,
      role: "session",
      readOnlyCeiling: scheduledRunIsReadOnlyScoped({ mode }, permission) && permission === "read-only",
    });
  assert.equal(scheduledRunIsReadOnlyScoped({ mode: "detect" }, "read-only"), true);
  assert.equal(scheduledRunIsReadOnlyScoped({ mode: "detect" }, "bypass"), false);
  assert.equal(scheduledRunIsReadOnlyScoped({ mode: "detect" }, undefined), false);
  assert.equal(scheduledRunIsReadOnlyScoped({ mode: "remediate" }, "read-only"), false);
  assert.equal(issue("detect", "read-only"), "read-only");
  assert.equal(issue("remediate", "read-only"), "session");
});

test("the read-only identity rejects every declared repository write action", () => {
  const p = readOnlyPrincipal();
  for (const command of daemonProtocolCommands.filter((entry) => entry.commandClass === "repo-write")) {
    const kind = "actionKind" in command ? command.actionKind : command.id;
    assert.throws(() => requireExecutionActionScope(p, { kind }), {
      code: "execution_credential_rejected",
      message: /allowlisted ledger queries/u,
    });
  }
});

test("every repo-read protocol command resolves through the execution request precheck", () => {
  // The request precheck resolves every credential-bearing method through actionForDaemonMethod,
  // so a repo-read command whose method stops resolving dies as unsupported_command before the
  // read-only allowlist can speak (F-2B12D3CB; the protocol-registry fallback fixed it for
  // repo.agenda.read and repo.agentRuntime.overview). Enumerate the whole class so the next
  // branch-owned read command fails here instead of in a dispatched worker's shell.
  const worker = principal(),
    // The local service controls (daemon service install/status/uninstall, daemon start) borrow the
    // handshake method as a sentinel: they never travel a daemon RPC request, so the precheck never
    // resolves them. Everything else the CLI can name must resolve.
    readCommands = daemonProtocolCommands.filter(
      (command) => command.commandClass === "repo-read" && command.method !== "protocol.hello",
    );
  for (const command of readCommands) {
    const kind = "actionKind" in command ? command.actionKind : command.id,
      params = {
        repo: { repoId: worker.repoId },
        payload: ["repo.task.run", "repo.task.read", "repo.trace.read"].includes(command.method)
          ? { action: { kind } }
          : {},
      };
    // The resident's private profile, history and proposal inbox stay owner-only.
    if (["repo.residentCeo.status", "repo.residentCeo.history", "repo.residentCeo.proposals"].includes(command.method))
      assert.throws(
        () => requireExecutionRequestScope(worker, command.method, params),
        { code: "execution_credential_rejected" },
        command.method,
      );
    else assert.doesNotThrow(() => requireExecutionRequestScope(worker, command.method, params), command.method);
    // The read-only dispatch narrows reads to its allowlist, but descriptor absence must never be
    // the rejection: unsupported_command here is the exact regression class this gate guards.
    try {
      requireExecutionRequestScope(readOnlyPrincipal(), command.method, params);
    } catch (error) {
      assert.equal((error as { code?: string }).code, "execution_credential_rejected", command.method);
    }
  }
});

test("execution credentials keep validator sources inside the dispatched repository", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-source-scope-"));
  try {
    const cell = {
        rootDir,
        cellCodedError: (code: string, text: string) => Object.assign(new Error(text), { code }),
        settings: {
          read: () => ({
            defaultVertical: "software/coding",
            defaultPreset: "standard-task",
            locale: "en-US",
            scaffolds: { task: "t", repository: "r" },
          }),
        },
        store: { readHead: () => null },
        projection: { readCut: () => ({ status: "ready", watermark: 1 }) },
        operationId: () => "op",
        input: { repoId: "repo" },
      } as never,
      principalBinding = {
        actor: { principal: { personId: "person-worker" }, executor: null },
        source: "local" as const,
        executionPrincipal: principal(),
      },
      localBinding = { actor: { principal: { personId: "person-worker" } }, source: "local" as const },
      validate = async (binding: object, verticalSource: string) =>
        executeRepoAction(cell, { kind: "vertical-validate", verticalSource } as never, binding as never),
      simulate = async (binding: object, verticalSource: string) =>
        executeRepoAction(cell, { kind: "vertical-simulate", verticalSource } as never, binding as never);
    for (const outside of ["../neighbor/vertical.json", "/etc/vertical.json"]) {
      await assert.rejects(validate(principalBinding, outside), { code: "execution_credential_rejected" });
      await assert.rejects(simulate(principalBinding, outside), { code: "execution_credential_rejected" });
    }
    // The same source stays reachable for the repository's own local principals.
    const receipt = (await validate(localBinding, "/etc/vertical.json")) as { readonly outcome: string };
    assert.equal(receipt.outcome, "applied");
    // Inside the repository the validator runs and reports availability itself.
    assert.equal(
      ((await validate(principalBinding, "verticals/none")) as { readonly outcome: string }).outcome,
      "applied",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("read-only dispatch admits sanitized fleet overview and runtime instance list while rejecting probe, cross-repo, and admin methods", () => {
  const p = readOnlyPrincipal();
  // Positive allowlist checks
  assert.doesNotThrow(() => requireExecutionRequestScope(p, "daemon.runtimeInstance.list", { payload: {} }));
  assert.doesNotThrow(() =>
    requireExecutionRequestScope(p, "daemon.runtimeInstance.list", {
      repo: { repoId: p.repoId },
      payload: { all: true },
    }),
  );
  assert.doesNotThrow(() =>
    requireExecutionRequestScope(p, "daemon.runtimeInstance.list", {
      repo: { repoId: p.repoId },
      payload: { probe: false },
    }),
  );
  assert.doesNotThrow(() =>
    requireExecutionRequestScope(p, "repo.fleet.overview.read", { repo: { repoId: p.repoId } }),
  );
  assert.doesNotThrow(() =>
    requireExecutionRequestScope(p, "repo.fleet.overview.read", { repo: { repoId: p.repoId }, payload: {} }),
  );
  assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "fleet-overview-read" }));

  // Negative checks: probing, invalid params, cross-repo, and non-allowlisted host/repo methods
  for (const [label, method, params] of [
    ["probe: true", "daemon.runtimeInstance.list", { repo: { repoId: p.repoId }, payload: { probe: true } }],
    ["non-boolean all", "daemon.runtimeInstance.list", { payload: { all: "yes" } }],
    ["unknown payload field", "daemon.runtimeInstance.list", { payload: { extra: true } }],
    ["unknown top-level key", "daemon.runtimeInstance.list", { payload: {}, extra: true }],
    ["missing payload", "daemon.runtimeInstance.list", {}],
    ["fleet overview unknown payload", "repo.fleet.overview.read", { repo: { repoId: p.repoId }, payload: { all: 1 } }],
    ["runtimeInstance.show", "daemon.runtimeInstance.show", { payload: { instanceId: "codex-1" } }],
    ["runtimeInstance.create", "daemon.runtimeInstance.create", { payload: { instanceId: "codex-1" } }],
    ["runtimeInstance.update", "daemon.runtimeInstance.update", { payload: { instanceId: "codex-1" } }],
    ["runtimeInstance.delete", "daemon.runtimeInstance.delete", { payload: { instanceId: "codex-1" } }],
    [
      "runtimeInstance.hostingCredential.set",
      "daemon.runtimeInstance.hostingCredential.set",
      { payload: { instanceId: "codex-1" } },
    ],
    [
      "runtimeInstance.auth.login",
      "repo.runtimeInstance.auth.login",
      { repo: { repoId: p.repoId }, payload: { instanceId: "codex-1" } },
    ],
    ["fleet.center.start", "daemon.fleet.center.start", { payload: { port: 7443 } }],
    ["fleet.center.read", "daemon.fleet.center.read", { payload: {} }],
    ["fleet.edge.sync", "daemon.fleet.edge.sync", { payload: {} }],
    ["residentCeo.config", "repo.residentCeo.config", { repo: { repoId: p.repoId }, payload: {} }],
    ["residentCeo.start", "repo.residentCeo.start", { repo: { repoId: p.repoId }, payload: {} }],
    ["residentCeo.stop", "repo.residentCeo.stop", { repo: { repoId: p.repoId }, payload: {} }],
    ["residentCeo.status", "repo.residentCeo.status", { repo: { repoId: p.repoId }, payload: {} }],
    ["residentCeo.chat", "repo.residentCeo.chat", { repo: { repoId: p.repoId }, payload: { message: "hi" } }],
    ["residentCeo.history", "repo.residentCeo.history", { repo: { repoId: p.repoId }, payload: {} }],
    ["residentCeo.proposals", "repo.residentCeo.proposals", { repo: { repoId: p.repoId }, payload: {} }],
    ["residentCeo.approve", "repo.residentCeo.approve", { repo: { repoId: p.repoId }, payload: { proposalId: "p" } }],
    ["residentCeo.reject", "repo.residentCeo.reject", { repo: { repoId: p.repoId }, payload: { proposalId: "p" } }],
  ] as const) {
    assert.throws(
      () => requireExecutionRequestScope(p, method, params as never),
      {
        code: "execution_credential_rejected",
        message: /allowlisted ledger queries.*ha daemon fleet status.*ha runtime instance list/u,
      },
      `${label} must be rejected with read-only-allowlist`,
    );
  }

  // Cross-repo attempts must be rejected
  for (const [label, method, params] of [
    ["runtimeInstance.list wrong repo", "daemon.runtimeInstance.list", { repo: { repoId: "other-repo" }, payload: {} }],
    ["fleet.overview.read wrong repo", "repo.fleet.overview.read", { repo: { repoId: "other-repo" } }],
    ["fleet.overview.read missing repo", "repo.fleet.overview.read", {}],
  ] as const) {
    assert.throws(
      () => requireExecutionRequestScope(p, method, params as never),
      { code: "execution_credential_rejected" },
      `${label} must be rejected`,
    );
  }

  // Non-read-only execution principals do not gain host runtimeInstance.list or fleet.overview.read scope
  for (const role of ["implementation", "reviewer", "session"] as const) {
    const worker = { ...principal(), role };
    assert.throws(
      () => requireExecutionRequestScope(worker, "daemon.runtimeInstance.list", { payload: {} }),
      { code: "execution_credential_rejected" },
      `${role} must not gain daemon.runtimeInstance.list`,
    );
    assert.throws(
      () => requireExecutionRequestScope(worker, "repo.fleet.overview.read", { repo: { repoId: worker.repoId } }),
      { code: "execution_credential_rejected" },
      `${role} must not gain repo.fleet.overview.read`,
    );
  }
});

test("read-only projections strip secrets, headers, credentialRefs, baseUrls, host paths, and cross-repo rows", () => {
  const now = "2026-11-26T15:00:00.000Z";
  const runtimeReceipt = projectReadOnlyRuntimeInstanceList({
    nodeId: "edge-node-a",
    now,
    instances: [
      {
        schemaVersion: 2,
        instanceId: "codex-prod",
        name: "Codex Primary",
        kindId: "codex",
        providerId: "openai",
        installationId: "inst-codex-1",
        executablePath: "/Users/alice/.local/bin/codex",
        models: ["gpt-6-sol", "gpt-6-mini"],
        availableModels: ["gpt-6-sol"],
        defaultModel: "gpt-6-sol",
        enabled: true,
        tier: 2,
        credentialSource: "operator",
        credentialRef: "credential:v1:openai-prod",
        apiKey: "sk-live-secret1234567890",
        hostingCredentialState: "configured",
        authMode: "api-key",
        authState: "configured",
        authReadiness: {
          status: "not_ready",
          code: "runtime_auth_failed",
          hint: "Missing /Users/alice/.codex/auth.json with token sk-secret1234567890",
          basis: "metadata",
        },
        permissionMode: "read-only",
        mcpPolicy: "disabled",
        isolationState: "enforced",
        configuration: {
          reasoningEffort: "high",
          fast: true,
          webSearch: "cached",
          baseUrl: "https://user:secretpass@gateway.internal/v1?api_key=sk-1234567890",
          baseUrlConfigured: true,
          allow_insecure_http: true,
          wire_api: "responses",
          requires_openai_auth: false,
          http_headers: { Authorization: "Bearer super-secret-token" },
          credential_header: "X-Custom-Key",
        },
        providerHealth: {
          nodeId: "edge-node-a",
          failureStreak: 3,
          cooldownUntil: null,
          frozen: true,
          frozenUntil: "2026-11-27T00:00:00.000Z",
          reason: "TLS key /etc/harness/tls/key.pem failed with Bearer secret-token-99999",
          lastFailureAt: "2026-11-26T14:55:00.000Z",
          lastResetAt: null,
        },
      },
    ],
  });
  assert.doesNotThrow(() => parseClientRpcResponse("daemon.runtimeInstance.list", runtimeReceipt));
  const serializedRuntime = JSON.stringify(runtimeReceipt);
  const projectedInstance = (runtimeReceipt.instances as Record<string, unknown>[])[0]!;
  assert.match(String(runtimeReceipt.summary), /Missing \["gpt-6-mini"\].*model_catalog_json/u);
  assert.doesNotMatch(String(runtimeReceipt.summary), /empty intersection/iu);
  assert.equal(projectedInstance.instanceId, "codex-prod");
  assert.equal(projectedInstance.kindId, "codex");
  assert.equal(projectedInstance.providerId, "openai");
  assert.deepEqual(projectedInstance.models, ["gpt-6-sol", "gpt-6-mini"]);
  assert.equal(projectedInstance.defaultModel, "gpt-6-sol");
  assert.equal(projectedInstance.enabled, true);
  assert.deepEqual(projectedInstance.configuration, {
    reasoningEffort: "high",
    fast: true,
    webSearch: "cached",
    baseUrlConfigured: true,
  });
  assert.equal((projectedInstance.providerHealth as Record<string, unknown>).status, "frozen");
  assert.equal((projectedInstance.authReadiness as Record<string, unknown>).hint, null);
  for (const forbidden of [
    "credentialRef",
    "credential:v1:",
    "apiKey",
    "sk-live-secret",
    "sk-secret1234567890",
    "secretpass",
    "gateway.internal",
    "http_headers",
    "httpHeaders",
    "credential_header",
    "credentialHeader",
    "X-Custom-Key",
    "super-secret-token",
    "secret-token-99999",
    "/Users/alice",
    "/etc/harness",
    "executablePath",
    "installationId",
    "credentialSource",
    "hostingCredentialState",
    "allow_insecure_http",
  ]) {
    assert.equal(serializedRuntime.includes(forbidden), false, `runtime receipt must not leak ${forbidden}`);
  }

  const rawOverview: FleetOverviewResult = {
    schema: "daemon.fleet-overview/v1",
    ok: true,
    repoId: "repo-alpha",
    mode: "remote-center",
    generatedAt: now,
    center: {
      nodeId: "center",
      daemonId: "default",
      startedAt: "2026-11-26T00:00:00.000Z",
      version: "0.1.0",
      commitSha: "abc1234",
    },
    centerRevision: 42,
    nodes: [
      {
        nodeId: "center",
        role: "center",
        owner: { kind: "value", text: "daemon" },
        build: { kind: "value", text: "0.1.0 @ abc1234" },
        online: { kind: "value", text: "running" },
        leases: [],
        replica: null,
        replicaReason: "center-local-writer",
        watch: { kind: "value", text: "local canonical writer" },
        lastFailure: { kind: "unavailable", reason: "no-session-failure-observed" },
      },
      {
        nodeId: "edge-alpha",
        role: "edge",
        owner: { kind: "unavailable", reason: "ENOENT /var/lib/harness/certs/node.pem" },
        build: { kind: "value", text: "abc1234" },
        online: { kind: "value", text: "connected" },
        leases: [],
        replica: {
          repoId: "repo-alpha",
          viewId: "view-alpha",
          centerRevision: 42,
          centerSequence: 100,
          ackRevision: 41,
          ackSequence: 99,
          ackedAt: now,
          lagRevisions: 1,
          lagCommits: 1,
          lagMs: 500,
          connected: true,
          delivery: "delta",
          syncFailure: {
            code: "tls_error",
            message: "Failed reading C:\\Users\\bob\\.harness\\ca.pem with credential:v1:edge-secret",
          },
        },
        replicaReason: "sync-failure:tls_error",
        watch: { kind: "unavailable", reason: "edge-sync-internals-not-exposed" },
        lastFailure: {
          kind: "value",
          text: "auth_failed @ 2026-11-26T14:50:00.000Z: key /Users/alice/.harness/tls/center.key Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlMTIzNA",
        },
      },
      {
        nodeId: "edge-other-repo",
        role: "edge",
        owner: { kind: "value", text: "person_other" },
        build: { kind: "value", text: "abc1234" },
        online: { kind: "value", text: "connected" },
        leases: [],
        replica: {
          repoId: "repo-beta",
          viewId: "view-beta",
          centerRevision: 10,
          centerSequence: 10,
          ackRevision: 10,
          ackSequence: 10,
          ackedAt: now,
          lagRevisions: 0,
          lagCommits: 0,
          lagMs: 0,
          connected: true,
          delivery: "current",
          syncFailure: null,
        },
        replicaReason: "replica-current",
        watch: { kind: "unavailable", reason: "edge-sync-internals-not-exposed" },
        lastFailure: { kind: "unavailable", reason: "no-session-failure-observed" },
      },
    ],
    links: [
      {
        nodeId: "edge-alpha",
        state: "lag",
        delivery: "delta",
        lagRevisions: 1,
        lagMs: 500,
        ackedAt: now,
        centerRevision: 42,
      },
      {
        nodeId: "edge-other-repo",
        state: "fresh",
        delivery: "current",
        lagRevisions: 0,
        lagMs: 0,
        ackedAt: now,
        centerRevision: 10,
      },
    ],
    events: [],
    notes: ["events-attribution=event-source"],
    warnings: ["failed reading ~/secrets/token.txt"],
  };
  assert.throws(() => projectReadOnlyFleetOverview(rawOverview, "repo-wrong"), {
    code: "execution_credential_rejected",
  });
  const sanitizedOverview = projectReadOnlyFleetOverview(rawOverview, "repo-alpha");
  assert.deepEqual(validateFleetOverview(sanitizedOverview), []);
  assert.deepEqual(
    sanitizedOverview.nodes.map((node) => node.nodeId),
    ["center", "edge-alpha"],
  );
  assert.deepEqual(
    sanitizedOverview.links.map((link) => link.nodeId),
    ["edge-alpha"],
  );
  const serializedOverview = JSON.stringify(sanitizedOverview);
  for (const forbidden of [
    "repo-beta",
    "edge-other-repo",
    "person_other",
    "/var/lib/harness",
    "C:\\\\Users\\\\bob",
    "credential:v1:edge-secret",
    "/Users/alice",
    "eyJhbGciOiJIUzI1NiJ9",
    "~/secrets/token.txt",
  ]) {
    assert.equal(serializedOverview.includes(forbidden), false, `fleet overview must not leak ${forbidden}`);
  }
});

test("decision reviewer credentials enforce strict single-decision and carried artifact scope while persisting null task bindings", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "decision-reviewer-credential-"));
  try {
    const p = {
        ...principal(),
        dispatchId: "dispatch_0123456789abcdef01234567",
        runtimeSessionId: "runtime_0123456789abcdef01234567",
        taskId: null,
        executionId: null,
        role: "reviewer" as const,
        reviewDecisionId: "dec_bound",
        source: { kind: "node" as const, nodeId: "edge-one" },
      },
      actor = {
        principal: { personId: p.personId },
        executor: { kind: "agent" as const, id: `runtime-session:${p.runtimeSessionId}` },
      },
      targetDigest = "sha256:decision-cut-1",
      expectedReportPath = `decisions/decision-dec_bound/artifacts/reports/${p.dispatchId}.md`,
      expectedPacketPath = `decisions/decision-dec_bound/artifacts/reports/${p.dispatchId}.json`;
    openDispatchStream(rootDir, {
      repoId: p.repoId,
      dispatchId: p.dispatchId,
      runtimeSessionId: p.runtimeSessionId,
      taskId: null,
      executionId: null,
      reviewTarget: { kind: "decision", decisionId: "dec_bound", digest: targetDigest },
      agentId: "closeout-reviewer",
      role: "reviewer",
      instanceId: "codex-edge",
      model: "gpt-5.6-sol",
      cwd: `harness/decisions/decision-dec_bound`,
      prompt: "Review decision dec_bound",
      startedAt: new Date().toISOString(),
      binding: { actor: { principal: { personId: p.personId }, executor: null }, source: p.source },
    });
    recordRuntimeExecutionPrincipal(
      rootDir,
      p.repoId,
      p.runtimeSessionId,
      "exec-cred-decision-reviewer",
      p.personId,
      p.expiresAt,
      [],
    );
    const persisted = findPersistedRuntimeExecutionPrincipal(rootDir, p.runtimeSessionId, p.dispatchId);
    assert.ok(persisted);
    assert.equal(persisted.role, "reviewer");
    assert.equal(persisted.taskId, null);
    assert.equal(persisted.executionId, null);
    assert.equal(persisted.reviewDecisionId, "dec_bound");

    const projection = {
        read: () => {
          throw new Error("decision reviewer scope must not read a null task");
        },
        readDispatchLifecycle(query: unknown) {
          return executionLifecycle(this, query);
        },
        readRuntimeSession: () => ({
          liveness: "live",
          outcome: null,
          taskBindings: [],
        }),
        readRuntimeDispatch: () => ({
          actor,
          source: p.source,
          payload: {
            dispatchId: p.dispatchId,
            taskId: null,
            executionId: null,
            role: "reviewer",
            reviewTarget: { kind: "decision", decisionId: "dec_bound", digest: targetDigest },
          },
        }),
        readDecision: () => ({ decision: { status: "proposed", reviews: [] } }),
        currentLease: () => null,
      } as never,
      binding = { executionPrincipal: p, actor, source: p.source },
      now = new Date().toISOString(),
      validDocChange = (docPath: string) => ({
        path: docPath,
        baseBlobSha256: null,
        policyId: "decision-report",
        candidate: {
          ref: "doc-sync-claims/0123456789abcdef0123456789abcdef",
          sha256: "a".repeat(64),
          size: 42,
          mediaType: "text/markdown",
        },
      }),
      validCarriedAction = {
        kind: "decision-review",
        decisionId: "dec_bound",
        reviewId: `review-${p.dispatchId}`,
        reviewContentDigest: targetDigest,
        reportRef: `harness/${expectedReportPath}`,
        docChanges: [validDocChange(expectedReportPath), validDocChange(expectedPacketPath)],
      };

    assert.doesNotThrow(() => requireExecutionActionScope(p, { kind: "decision-review", decisionId: "dec_bound" }));
    assert.doesNotThrow(() => requireCurrentExecutionScope({ action: validCarriedAction, binding, projection, now }));
    assert.doesNotThrow(() =>
      requireCurrentExecutionScope({
        action: {
          kind: "decision-review",
          decisionId: "dec_bound",
          fromFile: `harness/${expectedPacketPath}`,
        },
        binding,
        projection,
        now,
      }),
    );
    assert.doesNotThrow(() =>
      requireCurrentExecutionScope({
        action: {
          kind: "runtime-run",
          executionRuntimeIngress: { kind: "archive", archive: { runtimeSessionId: p.runtimeSessionId } },
        },
        binding: { ...binding, actor: { principal: { personId: p.personId }, executor: null } },
        projection,
        hostSettlement: true,
        now,
      }),
    );

    // Negative cases: cross-decision, arbiter/admin, re-dispatch, task review, forged reviewId/digest, out-of-bounds docChanges, inline JSON
    assert.throws(() => requireExecutionActionScope(p, { kind: "decision-review", decisionId: "dec_other" }), {
      code: "execution_credential_rejected",
    });
    assert.throws(() => requireExecutionActionScope(p, { kind: "decision-accept", decisionId: "dec_bound" }), {
      code: "execution_credential_rejected",
    });
    assert.throws(() => requireExecutionActionScope(p, { kind: "decision-dispatch-review", decisionId: "dec_bound" }), {
      code: "execution_credential_rejected",
    });
    assert.throws(() => requireExecutionActionScope(p, { kind: "task-review-execution", taskId: "task-1" }), {
      code: "execution_credential_rejected",
    });
    assert.throws(
      () =>
        requireCurrentExecutionScope({
          action: { ...validCarriedAction, reviewId: "review-forged" },
          binding,
          projection,
          now,
        }),
      { code: "execution_credential_rejected" },
    );
    assert.throws(
      () =>
        requireCurrentExecutionScope({
          action: { ...validCarriedAction, reviewContentDigest: "sha256:stale-cut" },
          binding,
          projection,
          now,
        }),
      { code: "execution_credential_rejected" },
    );
    assert.throws(
      () =>
        requireCurrentExecutionScope({
          action: { ...validCarriedAction, docChanges: [validDocChange("decisions/decision-dec_bound/decision.md")] },
          binding,
          projection,
          now,
        }),
      { code: "execution_credential_rejected" },
    );
    assert.throws(
      () =>
        requireCurrentExecutionScope({
          action: {
            kind: "decision-review",
            decisionId: "dec_bound",
            reviewId: `review-${p.dispatchId}`,
            reviewContentDigest: targetDigest,
          },
          binding,
          projection,
          now,
        }),
      { code: "execution_credential_rejected" },
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("execution credentials have exactly two same-repository resident CEO reads", () => {
  for (const p of [
    readOnlyPrincipal(),
    { ...readOnlyPrincipal(), role: "implementation" as const, taskId: "t", executionId: "e" },
  ]) {
    const params = { repo: { repoId: p.repoId }, payload: { delegationId: "d" } };
    for (const method of ["repo.residentCeo.delegation.read", "repo.residentCeo.delegations.list"] as const) {
      const request = method.endsWith(".list") ? { ...params, payload: {} } : params;
      requireExecutionRequestScope(p, method, request);
      assert.throws(() => requireExecutionRequestScope(p, method, { ...request, repo: { repoId: "other" } }), {
        code: "execution_credential_rejected",
      });
    }
    for (const verb of [
      "chat",
      "delegate",
      "delegation.cancel",
      "stop",
      "approve",
      "reject",
      "config",
      "start",
      "reset-session",
      "status",
      "proposals",
      "history",
    ])
      assert.throws(
        () =>
          requireExecutionRequestScope(
            p,
            ("repo.residentCeo." + verb) as Parameters<typeof requireExecutionRequestScope>[1],
            params,
          ),
        { code: "execution_credential_rejected" },
        verb,
      );
  }
});
