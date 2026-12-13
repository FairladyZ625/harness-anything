// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runtimeDefinitionSnapshotArtifact, submissionDigest } from "@harness-anything/kernel";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import {
  authenticateRuntimeExecutionCredential,
  authenticateRuntimeExecutionPrincipal,
  issueRuntimeExecutionCredential,
  readRuntimeExecutionPrincipal,
  executionCredentialRejected,
  runtimeExecutionLifetimeMs,
  steadyStateExecutionClientSweepOptions,
  triggerExpiredRuntimeExecutionClientSweep,
} from "../src/daemon-host/runtime-execution-credential.ts";
import { requireCurrentExecutionScope } from "../src/daemon-host/runtime-execution-scope.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { definition, initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { center, principal, executionLifecycle } from "./runtime-execution-credential.fixtures.ts";
import { fakeKeycloak } from "./keycloak.fixtures.ts";
import {
  policyTestRealm,
  provisionPolicyTestRepository,
  revokeTestPolicyGroup,
  withPolicyGroup,
} from "./keycloak-policy.fixtures.ts";
import { fixtureFence, seedSettingsEvent } from "./repo-settings.fixture.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("a cold center token before runtime execution authentication is a retryable identity outage", async () => {
  const cold = Object.assign(new Error("Keycloak could not be reached to acquire a center token."), {
    code: "daemon_error",
    cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
  });
  await assert.rejects(
    authenticateRuntimeExecutionPrincipal(async () => {
      throw cold;
    }, "harness-execution-dispatch-worker:secret"),
    (error: Error & { readonly code?: string }) => {
      assert.equal(error.code, "keycloak_unavailable");
      assert.match(error.message, /authenticating the runtime execution credential/u);
      assert.equal(error.cause, cold);
      return true;
    },
  );
});

test("expired credentials block worker writes with exact reason while hostSettlement permits physical exit and liveness/archive settlement", async () => {
  const realm = fakeKeycloak(),
    p = {
      ...principal(),
      role: "reviewer" as const,
      source: { kind: "node" as const, nodeId: "edge-one" },
      expiresAt: "2020-01-01T00:00:00.000Z",
    },
    implPrincipal = {
      ...principal(),
      dispatchId: "dispatch_222222222222222222222222",
      runtimeSessionId: "runtime_222222222222222222222222",
      role: "implementation" as const,
      source: { kind: "node" as const, nodeId: "edge-one" },
      expiresAt: "2020-01-01T00:00:00.000Z",
    };
  realm.node("edge-one", p.personId);
  await issueRuntimeExecutionCredential(center, p, realm.fetch);
  await issueRuntimeExecutionCredential(center, implPrincipal, realm.fetch);

  await assert.rejects(
    readRuntimeExecutionPrincipal(center, p.dispatchId, realm.fetch),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "execution_credential_rejected" &&
      /expired at 2020-01-01T00:00:00\.000Z/u.test(error.message) &&
      !/from-file/iu.test(error.message),
  );
  const settledPrincipal = await readRuntimeExecutionPrincipal(center, p.dispatchId, realm.fetch, {
    hostSettlement: true,
  });
  assert.equal(settledPrincipal.dispatchId, p.dispatchId);

  const actor = { principal: { personId: p.personId }, executor: null };
  let outcome: string | null = null;
  let liveness = "active";
  let reviewDigest = "old-cut";
  const baseProjection = {
    readDispatchLifecycle(query: Parameters<typeof executionLifecycle>[1]) {
      return executionLifecycle(this, query);
    },
    readRuntimeSession: () => ({
      liveness,
      outcome,
      taskBindings: [{ taskId: p.taskId, executionId: p.executionId }],
    }),
    readRuntimeDispatch: () => ({
      actor,
      source: p.source,
      payload: {
        dispatchId: p.dispatchId,
        role: "reviewer",
        reviewTarget: { kind: "task", taskId: p.taskId, executionId: p.executionId, digest: reviewDigest },
      },
    }),
    read: () => ({ snapshot: { executions: [{ executionId: p.executionId, submission: {} }] } }),
  } as never;

  const baseBinding = { executionPrincipal: p, actor, source: p.source };
  const implBinding = { executionPrincipal: implPrincipal, actor, source: implPrincipal.source };
  const implProjection = {
    readDispatchLifecycle(query: Parameters<typeof executionLifecycle>[1]) {
      return executionLifecycle(this, query);
    },
    readRuntimeSession: () => ({
      liveness: "exited",
      outcome: null,
      taskBindings: [{ taskId: implPrincipal.taskId, executionId: implPrincipal.executionId }],
    }),
    readRuntimeDispatch: () => ({
      actor,
      source: implPrincipal.source,
      payload: { dispatchId: implPrincipal.dispatchId, role: "implementation" },
    }),
    read: () => ({ snapshot: { executions: [{ executionId: implPrincipal.executionId, submission: {} }] } }),
  } as never;
  const now = "2026-01-01T00:00:00.000Z";
  // Worker business write still fails expiry even when requested after expiresAt.
  assert.throws(
    () =>
      requireCurrentExecutionScope({
        action: { kind: "task-progress-append", taskId: implPrincipal.taskId },
        binding: implBinding,
        projection: implProjection,
        now,
      }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "execution_credential_rejected" &&
      error.message.includes(`dispatch ${implPrincipal.dispatchId}`),
  );
  assert.doesNotThrow(() =>
    requireCurrentExecutionScope({
      action: {
        kind: "runtime-run",
        executionRuntimeIngress: {
          kind: "event",
          type: "runtime_session_exited",
          payload: { runtimeSessionId: implPrincipal.runtimeSessionId },
        },
      },
      binding: implBinding,
      projection: implProjection,
      now,
      hostSettlement: true,
    }),
  );
  // Physical negative terminal facts survive expiry and a superseded review cut.
  for (const action of [
    {
      kind: "runtime-run",
      executionRuntimeIngress: {
        kind: "event",
        type: "runtime_session_exited",
        payload: { runtimeSessionId: p.runtimeSessionId },
      },
    },
    {
      kind: "runtime-run",
      executionRuntimeIngress: {
        kind: "event",
        type: "runtime_session_outcome_observed",
        payload: { runtimeSessionId: p.runtimeSessionId, outcome: "failed" },
      },
    },
  ]) {
    assert.doesNotThrow(() =>
      requireCurrentExecutionScope({
        action,
        binding: baseBinding,
        projection: baseProjection,
        now,
        hostSettlement: true,
      }),
    );
  }
  const abandonment = {
    kind: "runtime-run",
    executionRuntimeIngress: {
      kind: "event",
      type: "runtime_session_outcome_observed",
      payload: {
        runtimeSessionId: p.runtimeSessionId,
        dispatchId: p.dispatchId,
        outcome: "unknown",
        exitCode: null,
        reasonCode: "ruling_resolved",
      },
    },
  };
  const ownerAbandonment = {
    action: abandonment,
    binding: baseBinding,
    projection: baseProjection,
    now,
    hostSettlement: true,
  };
  assert.doesNotThrow(() => requireCurrentExecutionScope(ownerAbandonment));
  assert.throws(
    () =>
      requireCurrentExecutionScope({
        ...ownerAbandonment,
        binding: {
          ...baseBinding,
          actor: { ...actor, executor: { kind: "agent", id: `runtime-session:${p.runtimeSessionId}` } },
        },
      }),
    { code: "execution_credential_rejected" },
  );
  // Archive still requires the current submitted cut, even during host settlement.
  reviewDigest = submissionDigest({} as never);
  // Cancelled dispatch admits archive cleanup alongside negativeTerminal, while rejecting liveness updates.
  outcome = "cancelled";
  assert.doesNotThrow(() =>
    requireCurrentExecutionScope({
      action: {
        kind: "runtime-run",
        executionRuntimeIngress: {
          kind: "archive",
          archive: { runtimeSessionId: p.runtimeSessionId, taskId: p.taskId, executionId: p.executionId },
        },
      },
      binding: baseBinding,
      projection: baseProjection,
      now,
      hostSettlement: true,
    }),
  );
  assert.throws(
    () =>
      requireCurrentExecutionScope({
        action: {
          kind: "runtime-run",
          executionRuntimeIngress: {
            kind: "event",
            type: "runtime_session_liveness_changed",
            payload: { runtimeSessionId: p.runtimeSessionId, liveness: "unknown" },
          },
        },
        binding: baseBinding,
        projection: baseProjection,
        now,
        hostSettlement: true,
      }),
    { code: "execution_credential_rejected" },
  );
  // Before cancellation, liveness_changed during settling adoption (after runtime_session_cancelled) is admitted.
  outcome = null;
  liveness = "settling";
  const settlingProjection = {
    ...(baseProjection as object),
    readDispatchLifecycle(query: { readonly runtimeSessionId: string }) {
      const dispatch = (baseProjection as { readRuntimeDispatch: (id: string) => any }).readRuntimeDispatch(
          query.runtimeSessionId,
        ),
        options = { source: dispatch.source, instanceId: "fixture", dispatchId: p.dispatchId };
      return dispatchLifecycleReadOf(() => [
        lifecycleEvent("R", query.runtimeSessionId, options),
        lifecycleEvent("S", query.runtimeSessionId, options),
        lifecycleEvent("C", query.runtimeSessionId, options),
      ])(query as never);
    },
  } as never;
  assert.doesNotThrow(() =>
    requireCurrentExecutionScope({
      action: {
        kind: "runtime-run",
        executionRuntimeIngress: {
          kind: "event",
          type: "runtime_session_liveness_changed",
          payload: { runtimeSessionId: p.runtimeSessionId, liveness: "unknown" },
        },
      },
      binding: baseBinding,
      projection: settlingProjection,
      now,
      hostSettlement: true,
    }),
  );

  // Accurate diagnostics on executionCredentialRejected for expired/revoked reviewer credentials.
  const revokedErr = executionCredentialRejected("revoked", { role: "reviewer", dispatchId: p.dispatchId });
  assert.match(revokedErr.message, /revoked/u);
  assert.doesNotMatch(revokedErr.message, /expired|--from-file/u);
  const expiredErr = executionCredentialRejected("expired", {
    role: "reviewer",
    dispatchId: p.dispatchId,
    expiresAt: p.expiresAt,
  });
  assert.match(expiredErr.message, /expired at 2020-01-01T00:00:00\.000Z/u);
  assert.doesNotMatch(expiredErr.message, /--from-file/u);
});

test("steady-state settlement sweep prunes old expired execution clients in bounded batches while preserving hostSettlement grace window, live clients, and nodes", async () => {
  const realm = fakeKeycloak(),
    nowMs = Date.parse("2026-11-29T12:00:00.000Z"),
    pastGraceIso = new Date(nowMs - runtimeExecutionLifetimeMs - 60_000).toISOString(),
    withinGraceIso = new Date(nowMs - 60_000).toISOString(),
    liveIso = new Date(nowMs + 60_000).toISOString();
  realm.node("edge-preserved", "person-worker");

  const seedLegacyClient = async (entry: ReturnType<typeof principal>) => {
    const response = await realm.fetch(`${center.url}/admin/realms/harness/clients`, {
      method: "POST",
      headers: { authorization: "Bearer center-token", "content-type": "application/json" },
      body: JSON.stringify({
        clientId: `harness-execution-${entry.dispatchId}`,
        secret: "legacy-secret",
        enabled: true,
        serviceAccountsEnabled: true,
        fullScopeAllowed: false,
        attributes: { harness_execution: JSON.stringify(entry) },
      }),
    });
    assert.equal(response.ok, true);
  };

  // Seed more old expired legacy clients than maxDeletes (25) to prove steady-state pruning is bounded.
  const oldCount = steadyStateExecutionClientSweepOptions.maxDeletes + 5;
  for (let index = 0; index < oldCount; index += 1) {
    await seedLegacyClient({
      ...principal(),
      dispatchId: `dispatch-old-${String(index).padStart(2, "0")}`,
      runtimeSessionId: `runtime-old-${String(index).padStart(2, "0")}`,
      expiresAt: pastGraceIso,
    });
  }
  await seedLegacyClient({
    ...principal(),
    dispatchId: "dispatch-recent-grace",
    runtimeSessionId: "runtime-recent-grace",
    expiresAt: withinGraceIso,
  });
  await seedLegacyClient({
    ...principal(),
    dispatchId: "dispatch-live",
    runtimeSessionId: "runtime-live",
    expiresAt: liveIso,
  });

  let centerCalls = 0;
  const centerAuthority = async () => {
    centerCalls += 1;
    return {
      provider: center.provider.withFetchPort!(realm.fetch),
      accessToken: center.accessToken,
    };
  };

  // Concurrent settlements share a single in-flight sweep.
  await Promise.all([
    triggerExpiredRuntimeExecutionClientSweep(centerAuthority, nowMs),
    triggerExpiredRuntimeExecutionClientSweep(centerAuthority, nowMs),
  ]);
  assert.equal(centerCalls, 1, "concurrent settlement sweeps coalesce into a single in-flight pass");
  assert.equal(
    realm.nodeClients.size,
    1 + 5 + 1 + 1,
    "first bounded pass deletes maxDeletes old clients while keeping remaining 5 old, grace, live, and node clients",
  );
  assert.ok(realm.nodeClients.has("harness-node-edge-preserved"));
  assert.ok(realm.nodeClients.has("harness-execution-dispatch-recent-grace"));
  assert.ok(realm.nodeClients.has("harness-execution-dispatch-live"));

  // Next settlement drains the remaining 5 old expired clients while still keeping grace, live, and node clients.
  await triggerExpiredRuntimeExecutionClientSweep(centerAuthority, nowMs);
  assert.equal(centerCalls, 2);
  assert.deepEqual([...realm.nodeClients.keys()].sort(), [
    "harness-execution-dispatch-live",
    "harness-execution-dispatch-recent-grace",
    "harness-node-edge-preserved",
  ]);
});

test("center restart wipes in-memory capability store yet permits verified hostSettlement while failing closed for worker writes and every negative control", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-center-restart-settlement-"));
  const otherRootDir = mkdtempSync(path.join(tmpdir(), "ha-center-restart-other-repo-"));
  const repoId = workspaceId("center-restart-settlement");
  const otherRepoId = workspaceId("center-restart-other-repo");
  const personId = "person-restart-edge-owner";
  const nodeId = "edge-restart-node";
  const otherNodeId = "edge-restart-other-node";
  const setNodeMetadata = (
    targetNodeId: string,
    ownerPersonId: string,
    overrides?: { readonly state?: string; readonly revocation?: "complete" | "pending" },
  ) => {
    policyTestRealm.keycloak.node(targetNodeId, ownerPersonId);
    const client = policyTestRealm.keycloak.nodeClients.get(`harness-node-${targetNodeId}`);
    assert.ok(client);
    const current = JSON.parse(client.attributes.harness_device!) as Record<string, unknown>;
    client.attributes.harness_person_id = ownerPersonId;
    client.attributes.harness_device = JSON.stringify({
      ...current,
      personId: ownerPersonId,
      ...(overrides?.state ? { state: overrides.state } : {}),
      ...(overrides?.revocation ? { revocation: overrides.revocation } : {}),
    });
  };
  const makeCenter = () => {
    const provider = new KeycloakPolicyAdapter(
      { url: policyTestRealm.url, realm: "harness", resourceServerClientId: "harness-center" },
      policyTestRealm.fetch,
    );
    const authority = async () => ({
      url: policyTestRealm.url,
      realm: "harness",
      clientId: "harness-center",
      accessToken: "center-token",
      provider,
    });
    return { provider, authority };
  };

  try {
    initIngressRepo(rootDir, 0);
    initIngressRepo(otherRootDir, 0);
    provisionPolicyTestRepository(repoId);
    provisionPolicyTestRepository(otherRepoId);
    const fence = fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs"));
    const otherFence = fixtureFence(
      otherRepoId,
      otherRootDir,
      path.join(otherRootDir, ".harness/fixture-writer-epochs"),
    );
    seedSettingsEvent({ repoId, rootDir, writerEpochFence: fence });
    seedSettingsEvent({ repoId: otherRepoId, rootDir: otherRootDir, writerEpochFence: otherFence });
    setNodeMetadata(nodeId, personId);
    setNodeMetadata(otherNodeId, personId);

    const beforeRestart = makeCenter();
    let activeCenter = beforeRestart;
    const dynamicCenter = async () => activeCenter.authority();

    const localAdmin = withPolicyGroup(
      { actor: { principal: { personId }, executor: null }, source: "local" as const },
      "admin",
    );
    const nodeBindingFor = (targetNodeId: string, extra?: Partial<RepoCellBinding>): RepoCellBinding => ({
      ...localAdmin,
      source: { kind: "node", nodeId: targetNodeId },
      identityAuthorization: {
        ...localAdmin.identityAuthorization,
        center: dynamicCenter,
      },
      ...extra,
    });

    const cell = await openRepoWriterCell(
      {
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "center-restart-owner",
        authorizationCenter: dynamicCenter,
        defaultWriterEpochFence: fence,
      },
      { close: async () => undefined } as never,
    );
    const otherCell = await openRepoWriterCell(
      {
        repoId: otherRepoId,
        rootDir: canonicalRoot(otherRootDir),
        ownerId: "center-restart-other-owner",
        authorizationCenter: dynamicCenter,
        defaultWriterEpochFence: otherFence,
      },
      { close: async () => undefined } as never,
    );

    try {
      const created = await cell.run(
        { kind: "task-create", title: "Center restart settlement task", idempotencyKey: "create-restart-1" },
        localAdmin,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const taskId = String((created as unknown as { taskId: string }).taskId);
      await cell.settlePendingMaterialization("task-create");
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, localAdmin),
      );

      const identity = runtimeDispatchIdentity(repoId, "center-restart-dispatch-1");
      const started = await cell.run(
        { kind: "task-start", taskId, idempotencyKey: "start-restart-1" },
        nodeBindingFor(nodeId, {
          actor: {
            principal: { personId },
            executor: null,
          },
        }),
      );
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const executionId = String((started as unknown as { executionId: string }).executionId);

      // Admit the edge dispatch BEFORE Pure Center restarts: issues an in-memory Ed25519 capability token
      // on `beforeRestart.provider` with ZERO legacy Keycloak `harness-execution-*` client.
      const artifact = runtimeDefinitionSnapshotArtifact(definition);
      const dispatchReceipt = await cell.runtimeIngress(
        {
          kind: "event",
          type: "runtime_dispatch_requested",
          opId: "dispatch-restart-1",
          payload: {
            ...identity,
            taskId,
            executionId,
            role: "implementer",
            instanceId: definition.instanceId,
            installationId: definition.installationId,
            kindId: definition.kindId,
            dispatchKey: "center-restart-dispatch-1",
            definitionSnapshotRef: artifact.ref,
            definitionSnapshot: definition,
          },
          resultBody: artifact.body,
          dispatchContext: { role: "implementer", taskId, executionId, launchGeneration: 1 },
        },
        nodeBindingFor(nodeId),
      );
      assert.equal(dispatchReceipt.outcome, "applied", JSON.stringify(dispatchReceipt));
      const issuedCredential = String((dispatchReceipt as { executionCredential?: unknown }).executionCredential ?? "");
      assert.match(issuedCredential, /^harness-execution-/u);
      assert.equal(
        policyTestRealm.keycloak.nodeClients.has(`harness-execution-${identity.dispatchId}`),
        false,
        "CH3 dispatch must not create a legacy Keycloak execution client",
      );
      const workerPrincipal = await authenticateRuntimeExecutionCredential(
        await beforeRestart.authority(),
        issuedCredential,
      );
      assert.equal(workerPrincipal.dispatchId, identity.dispatchId);

      // Admit a second dispatch BEFORE Pure Center restarts and explicitly revoke it BEFORE creating the replacement center.
      const revokedCreated = await cell.run(
        {
          kind: "task-create",
          title: "Revoked before center restart task",
          idempotencyKey: "create-restart-revoked-1",
        },
        localAdmin,
      );
      assert.equal(revokedCreated.outcome, "applied", JSON.stringify(revokedCreated));
      const revokedTaskId = String((revokedCreated as unknown as { taskId: string }).taskId);
      await cell.settlePendingMaterialization("task-create");
      await realizeTaskPlanFixture(
        rootDir,
        String((revokedCreated as Record<string, unknown>).packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, localAdmin),
      );
      const revokedStarted = await cell.run(
        { kind: "task-start", taskId: revokedTaskId, idempotencyKey: "start-restart-revoked-1" },
        nodeBindingFor(nodeId, { actor: { principal: { personId }, executor: null } }),
      );
      assert.equal(revokedStarted.outcome, "applied", JSON.stringify(revokedStarted));
      const revokedExecutionId = String((revokedStarted as unknown as { executionId: string }).executionId);
      const revokedIdentity = runtimeDispatchIdentity(repoId, "center-restart-revoked-dispatch-1");
      const revokedDispatchReceipt = await cell.runtimeIngress(
        {
          kind: "event",
          type: "runtime_dispatch_requested",
          opId: "dispatch-restart-revoked-1",
          payload: {
            ...revokedIdentity,
            taskId: revokedTaskId,
            executionId: revokedExecutionId,
            role: "implementer",
            instanceId: definition.instanceId,
            installationId: definition.installationId,
            kindId: definition.kindId,
            dispatchKey: "center-restart-revoked-dispatch-1",
            definitionSnapshotRef: artifact.ref,
            definitionSnapshot: definition,
          },
          resultBody: artifact.body,
          dispatchContext: {
            role: "implementer",
            taskId: revokedTaskId,
            executionId: revokedExecutionId,
            launchGeneration: 1,
          },
        },
        nodeBindingFor(nodeId),
      );
      assert.equal(revokedDispatchReceipt.outcome, "applied", JSON.stringify(revokedDispatchReceipt));
      await beforeRestart.provider.revokeExecutionCredential("center-token", revokedIdentity.dispatchId);
      assert.equal(
        policyTestRealm.keycloak.nodeClients.get(`harness-execution-${revokedIdentity.dispatchId}`)?.enabled,
        false,
        "explicit revocation must persist a disabled tombstone client in Keycloak",
      );

      // Simulate Pure Center restart: brand-new KeycloakPolicyAdapter with empty #dispatches and RevocationEpochTracker.
      const afterRestart = makeCenter();
      activeCenter = afterRestart;

      // 0. Revoke-before-restart regression: dispatch revoked on the pre-restart center MUST stay rejected on the replacement center
      // across exit, outcome, and archive settlement even after expired-client GC sweeps run.
      await triggerExpiredRuntimeExecutionClientSweep(
        afterRestart.authority,
        Date.now() + runtimeExecutionLifetimeMs * 10,
      );
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "revoked-before-restart-exit",
            payload: { runtimeSessionId: revokedIdentity.runtimeSessionId, dispatchId: revokedIdentity.dispatchId },
          },
          nodeBindingFor(nodeId),
        ),
        { code: "execution_credential_rejected" },
      );
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_outcome_observed",
            opId: "revoked-before-restart-outcome",
            payload: {
              runtimeSessionId: revokedIdentity.runtimeSessionId,
              dispatchId: revokedIdentity.dispatchId,
              outcome: "failed",
              exitCode: 1,
              resultRef: `artifact:runtime-result/sha256/${createHash("sha256").update("revoked").digest("hex")}`,
              result: {
                sha256: createHash("sha256").update("revoked").digest("hex"),
                size: 7,
                mediaType: "text/plain; charset=utf-8",
              },
            },
            resultBody: "revoked",
          },
          nodeBindingFor(nodeId),
        ),
        { code: "execution_credential_rejected" },
      );
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "archive",
            archive: {
              dispatchId: revokedIdentity.dispatchId,
              taskId: revokedTaskId,
              executionId: revokedExecutionId,
              instanceId: definition.instanceId,
              model: definition.model,
              reasoningEffort: null,
              fast: false,
              cwd: rootDir,
              prompt: "Revoked before restart.",
              runtimeSessionId: revokedIdentity.runtimeSessionId,
              providerSessionId: null,
              startedAt: "2026-12-13T00:00:00.000Z",
              endedAt: "2026-12-13T00:05:00.000Z",
              outcome: "failed",
              exitCode: 1,
              resultRef: `artifact:runtime-result/sha256/${createHash("sha256").update("revoked").digest("hex")}`,
              resultText: "revoked",
              attemptGroupId: "group-restart-revoked-1",
              attemptIndex: 1,
              provider: { instance: definition.instanceId, model: definition.model },
              classification: "failed",
            },
          },
          nodeBindingFor(nodeId),
        ),
        { code: "execution_credential_rejected" },
      );

      // 1. Worker-bearing calls (hostSettlement: false) STILL fail closed after restart.
      await assert.rejects(authenticateRuntimeExecutionCredential(await afterRestart.authority(), issuedCredential), {
        code: "execution_credential_rejected",
      });
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_liveness_changed",
            opId: "worker-liveness-after-restart",
            payload: { runtimeSessionId: identity.runtimeSessionId, liveness: "live" },
          },
          nodeBindingFor(nodeId, { executionPrincipal: workerPrincipal }),
        ),
        { code: "execution_credential_rejected" },
      );

      // 2. Negative control: wrong node source fails closed even on hostSettlement: true.
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "wrong-node-exit",
            payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
          },
          nodeBindingFor(otherNodeId),
        ),
        { code: "execution_credential_rejected" },
      );

      // 3. Negative control: revoked person authorization fails closed on hostSettlement: true.
      activeCenter = afterRestart;
      revokeTestPolicyGroup(personId, "admin");
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "revoked-person-exit",
            payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
          },
          nodeBindingFor(nodeId),
        ),
        { code: "authorization_denied" },
      );
      withPolicyGroup({ actor: { principal: { personId }, executor: null }, source: "local" as const }, "admin");

      // 5. Negative control: revoked node fails closed on hostSettlement: true.
      const revokedNodeCenter = makeCenter();
      await revokedNodeCenter.provider.revokeNodeConsent("center-token", nodeId, personId);
      activeCenter = revokedNodeCenter;
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "revoked-node-exit",
            payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
          },
          nodeBindingFor(nodeId),
        ),
        { code: "execution_credential_rejected" },
      );

      // 6. Negative control: transferred node ownership fails closed on hostSettlement: true.
      activeCenter = afterRestart;
      setNodeMetadata(nodeId, "person-another-owner");
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "transferred-node-exit",
            payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
          },
          nodeBindingFor(nodeId),
        ),
        { code: "execution_credential_rejected" },
      );

      // 7. Negative control: inactive node or incomplete revocation fails closed on hostSettlement: true.
      setNodeMetadata(nodeId, personId, { state: "disabled", revocation: "complete" });
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "inactive-node-exit",
            payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
          },
          nodeBindingFor(nodeId),
        ),
        { code: "execution_credential_rejected" },
      );
      setNodeMetadata(nodeId, personId, { state: "active", revocation: "pending" });
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "pending-revocation-node-exit",
            payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
          },
          nodeBindingFor(nodeId),
        ),
        { code: "execution_credential_rejected" },
      );

      // Restore healthy active node ownership for positive settlement & wrong-repo checks.
      setNodeMetadata(nodeId, personId, { state: "active", revocation: "complete" });

      // 8. Negative control: wrong repository rejects hostSettlement (unadmitted in otherRepo, and mismatched repoId principal).
      const wrongRepoExit = await otherCell.runtimeIngress(
        {
          kind: "event",
          type: "runtime_session_exited",
          opId: "wrong-repo-exit",
          payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
        },
        nodeBindingFor(nodeId),
      );
      assert.equal(wrongRepoExit.ok, false, "unadmitted dispatch on another repo must not succeed");
      const wrongRepoCenter = makeCenter();
      await issueRuntimeExecutionCredential(await wrongRepoCenter.authority(), {
        ...workerPrincipal,
        repoId: otherRepoId,
      });
      activeCenter = wrongRepoCenter;
      await assert.rejects(
        cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "mismatched-repo-principal-exit",
            payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
          },
          nodeBindingFor(nodeId),
        ),
        { code: "execution_credential_rejected" },
      );

      // 9. Positive hostSettlement after center restart: liveness, exited, outcome_observed, and archive ALL succeed cleanly!
      activeCenter = afterRestart;
      const livenessReceipt = await cell.runtimeIngress(
        {
          kind: "event",
          type: "runtime_session_liveness_changed",
          opId: "host-liveness-after-restart",
          payload: { runtimeSessionId: identity.runtimeSessionId, liveness: "live" },
        },
        nodeBindingFor(nodeId),
      );
      assert.equal(livenessReceipt.outcome, "applied", JSON.stringify(livenessReceipt));

      const exitReceipt = await cell.runtimeIngress(
        {
          kind: "event",
          type: "runtime_session_exited",
          opId: "host-exit-after-restart",
          payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
        },
        nodeBindingFor(nodeId),
      );
      assert.equal(exitReceipt.outcome, "applied", JSON.stringify(exitReceipt));

      const resultBody = "Worker finished cleanly across center restart.";
      const resultSha = createHash("sha256").update(resultBody).digest("hex");
      const resultRef = `artifact:runtime-result/sha256/${resultSha}`;
      const outcomeReceipt = await cell.runtimeIngress(
        {
          kind: "event",
          type: "runtime_session_outcome_observed",
          opId: "host-outcome-after-restart",
          payload: {
            runtimeSessionId: identity.runtimeSessionId,
            dispatchId: identity.dispatchId,
            outcome: "succeeded",
            exitCode: 0,
            resultRef,
            result: {
              sha256: resultSha,
              size: Buffer.byteLength(resultBody),
              mediaType: "text/plain; charset=utf-8",
            },
          },
          resultBody,
        },
        nodeBindingFor(nodeId),
      );
      assert.equal(outcomeReceipt.outcome, "applied", JSON.stringify(outcomeReceipt));

      const archiveReceipt = await cell.runtimeIngress(
        {
          kind: "archive",
          archive: {
            dispatchId: identity.dispatchId,
            taskId,
            executionId,
            instanceId: definition.instanceId,
            model: definition.model,
            reasoningEffort: null,
            fast: false,
            cwd: rootDir,
            prompt: "Finish work.",
            runtimeSessionId: identity.runtimeSessionId,
            providerSessionId: null,
            startedAt: "2026-12-13T00:00:00.000Z",
            endedAt: "2026-12-13T00:05:00.000Z",
            outcome: "succeeded",
            exitCode: 0,
            resultRef,
            resultText: resultBody,
            attemptGroupId: "group-restart-1",
            attemptIndex: 1,
            provider: { instance: definition.instanceId, model: definition.model },
            classification: "completed",
          },
        },
        nodeBindingFor(nodeId),
      );
      assert.equal(archiveReceipt.outcome, "applied", JSON.stringify(archiveReceipt));
    } finally {
      await cell.close();
      await otherCell.close();
    }
  } finally {
    removeTempRepository(rootDir);
    removeTempRepository(otherRootDir);
  }
});
