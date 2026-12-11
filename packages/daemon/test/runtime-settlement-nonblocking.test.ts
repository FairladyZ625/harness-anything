// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  runtimeDefinitionSnapshotArtifact,
  type AgentDefinitionSnapshot,
  type AuthorizationProvider,
} from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { definition, initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { policyTestCenter, provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { fixtureFence, seedSettingsEvent } from "./repo-settings.fixture.ts";
import { eventually } from "./schedule-actions.fixtures.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const operatorActor = { principal: { personId: "settlement-nonblock-operator" }, executor: null } as const;
const baseBinding = { actor: operatorActor, source: "local" as const };
const runtimeDef: AgentDefinitionSnapshot = {
  ...definition,
};

function wrapCenterForTaskRelease(
  baseCenter: typeof policyTestCenter,
  onTaskRelease: () => Promise<"allow" | "deny">,
): typeof policyTestCenter {
  return async () => {
    const center = await baseCenter();
    const wrapProvider = (inner: AuthorizationProvider): AuthorizationProvider =>
      new Proxy(inner, {
        get(target, prop) {
          if (prop === "authorizePerson") {
            return async (request: Parameters<AuthorizationProvider["authorizePerson"]>[0]) => {
              if (request.action === "task-release") {
                const verdict = await onTaskRelease();
                if (verdict === "deny") {
                  return { outcome: "denied", reasonCode: "policy_denied_in_test" };
                }
              }
              return target.authorizePerson(request);
            };
          }
          if (prop === "withFetchPort" && target.withFetchPort) {
            return (port: Parameters<NonNullable<AuthorizationProvider["withFetchPort"]>>[0]) =>
              wrapProvider(target.withFetchPort!(port));
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    return {
      ...center,
      provider: wrapProvider(center.provider),
    };
  };
}

function bindingWithCenter(
  binding: ReturnType<typeof withPolicyGroup>,
  center: typeof policyTestCenter,
): RepoCellBinding {
  return {
    ...binding,
    identityAuthorization: {
      ...binding.identityAuthorization,
      center,
    },
  };
}

test(
  "slow async authorizeRuntimeRepoAction during runtimeIngress settlement does not block independent repo writes and stays idempotent",
  { timeout: 60_000 },
  async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settlement-nonblock-ingress-"));
    const repoId = workspaceId("settlement-nonblock-ingress");
    let taskReleaseAuthCalls = 0;
    const releaseAuthGate = Promise.withResolvers<void>();
    const releaseAuthEntered = Promise.withResolvers<void>();
    let holdNextTaskRelease = false;
    let denyNextTaskRelease = false;

    const interceptedCenter = wrapCenterForTaskRelease(policyTestCenter, async () => {
      taskReleaseAuthCalls += 1;
      if (holdNextTaskRelease) {
        holdNextTaskRelease = false;
        releaseAuthEntered.resolve();
        await releaseAuthGate.promise;
      }
      return denyNextTaskRelease ? "deny" : "allow";
    });

    try {
      initIngressRepo(rootDir, 0);
      provisionPolicyTestRepository(repoId);
      const fence = fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs"));
      seedSettingsEvent({ repoId, rootDir, writerEpochFence: fence });
      const adminBinding = withPolicyGroup(baseBinding, "admin");
      const gatedBinding = bindingWithCenter(adminBinding, interceptedCenter);
      const cell = await openRepoWriterCell(
        {
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "settlement-nonblock-owner",
          authorizationCenter: interceptedCenter,
          defaultWriterEpochFence: fence,
        },
        { close: async () => undefined } as never,
      );

      try {
        const created = await cell.run(
          { kind: "task-create", title: "Settlement non-blocking task", idempotencyKey: "create-nonblock" },
          adminBinding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const taskId = String((created as unknown as { taskId: string }).taskId);
        await cell.settlePendingMaterialization("task-create");
        await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
          cell.run({ kind: "doc-submit", paths: [planPath] }, adminBinding),
        );

        const identity = runtimeDispatchIdentity(repoId, "nonblock-dispatch-1");
        const runtimeBinding: RepoCellBinding = {
          ...gatedBinding,
          actor: {
            principal: operatorActor.principal,
            executor: { kind: "agent", id: `runtime-session:${identity.runtimeSessionId}` },
          },
        };
        const started = await cell.run(
          { kind: "task-start", taskId, idempotencyKey: "start-nonblock-1" },
          runtimeBinding,
        );
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        const executionId = String((started as unknown as { executionId: string }).executionId);

        const artifact = runtimeDefinitionSnapshotArtifact(runtimeDef);
        const dispatchReceipt = await cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_dispatch_requested",
            opId: "dispatch-nonblock-1",
            payload: {
              ...identity,
              taskId,
              executionId,
              role: "implementer",
              instanceId: runtimeDef.instanceId,
              installationId: runtimeDef.installationId,
              kindId: runtimeDef.kindId,
              dispatchKey: "nonblock-dispatch-1",
              definitionSnapshotRef: artifact.ref,
              definitionSnapshot: runtimeDef,
            },
            resultBody: artifact.body,
            dispatchContext: { role: "implementer", taskId, executionId, launchGeneration: 1 },
          },
          gatedBinding,
        );
        assert.equal(dispatchReceipt.outcome, "applied", JSON.stringify(dispatchReceipt));

        const exited = await cell.runtimeIngress(
          {
            kind: "event",
            type: "runtime_session_exited",
            opId: "exit-nonblock-1",
            payload: { runtimeSessionId: identity.runtimeSessionId, dispatchId: identity.dispatchId },
          },
          gatedBinding,
        );
        assert.equal(exited.outcome, "applied", JSON.stringify(exited));

        const resultBody = "completed work";
        const resultSha = createHash("sha256").update(resultBody).digest("hex");
        const outcomeAction = {
          kind: "event" as const,
          type: "runtime_session_outcome_observed" as const,
          opId: "outcome-nonblock-1",
          payload: {
            runtimeSessionId: identity.runtimeSessionId,
            dispatchId: identity.dispatchId,
            outcome: "succeeded",
            exitCode: 0,
            resultRef: `artifact:runtime-result/sha256/${resultSha}`,
            result: { sha256: resultSha, size: Buffer.byteLength(resultBody), mediaType: "text/plain; charset=utf-8" },
          },
          resultBody,
        };

        // Hold the async task-release authorization in flight and verify an independent write on the
        // same repository's exclusive write queue finishes BEFORE settlement authorization completes.
        holdNextTaskRelease = true;
        const settlementPromise = cell.runtimeIngress(outcomeAction, gatedBinding);
        await releaseAuthEntered.promise;

        const independentWrite = await cell.run(
          {
            kind: "fact-record",
            statement: "Independent write completed while settlement auth was in flight",
            evidenceSource: "test:runtime-settlement-nonblocking",
            confidence: "high",
            memoryClass: "semantic",
            memoryTags: [],
          },
          adminBinding,
        );
        assert.equal(
          independentWrite.outcome,
          "applied",
          "independent repo write must not wait behind in-flight settlement authorization",
        );

        releaseAuthGate.resolve();
        const settlementReceipt = await settlementPromise;
        assert.equal(settlementReceipt.outcome, "applied", JSON.stringify(settlementReceipt));
        assert.equal(
          taskReleaseAuthCalls,
          1,
          "prepared task-release authorization must be reused inside the exclusive commit turn without re-querying",
        );

        const eventsAfterFirst = makeTaskEventReader({ repoId, rootDir }).read().events;
        const releaseEventsFirst = eventsAfterFirst.filter((event) => event.type === "lease_released");
        assert.equal(releaseEventsFirst.length, 1, "settlement must release the task lease exactly once");

        // Idempotent replay of the same outcome opId must not double-release or error.
        const replayReceipt = await cell.runtimeIngress(outcomeAction, gatedBinding);
        assert.ok(
          replayReceipt.outcome === "applied" || replayReceipt.outcome === "no_changes",
          `replayed settlement must remain idempotent: ${JSON.stringify(replayReceipt)}`,
        );
        const eventsAfterReplay = makeTaskEventReader({ repoId, rootDir }).read().events;
        assert.equal(
          eventsAfterReplay.filter((event) => event.type === "lease_released").length,
          1,
          "idempotent replay must not emit a duplicate lease release",
        );

        // Fail-closed authorization check: a denied task-release must reject settlement and keep the lease held.
        const identity2 = runtimeDispatchIdentity(repoId, "nonblock-dispatch-2");
        const runtimeBinding2: RepoCellBinding = {
          ...gatedBinding,
          actor: {
            principal: operatorActor.principal,
            executor: { kind: "agent", id: `runtime-session:${identity2.runtimeSessionId}` },
          },
        };
        const started2 = await cell.run(
          { kind: "task-start", taskId, idempotencyKey: "start-nonblock-2" },
          runtimeBinding2,
        );
        assert.equal(started2.outcome, "applied", JSON.stringify(started2));
        const executionId2 = String((started2 as unknown as { executionId: string }).executionId);

        assert.equal(
          (
            await cell.runtimeIngress(
              {
                kind: "event",
                type: "runtime_dispatch_requested",
                opId: "dispatch-nonblock-2",
                payload: {
                  ...identity2,
                  taskId,
                  executionId: executionId2,
                  role: "implementer",
                  instanceId: runtimeDef.instanceId,
                  installationId: runtimeDef.installationId,
                  kindId: runtimeDef.kindId,
                  dispatchKey: "nonblock-dispatch-2",
                  definitionSnapshotRef: artifact.ref,
                  definitionSnapshot: runtimeDef,
                },
                resultBody: artifact.body,
                dispatchContext: { role: "implementer", taskId, executionId: executionId2, launchGeneration: 1 },
              },
              gatedBinding,
            )
          ).outcome,
          "applied",
        );
        assert.equal(
          (
            await cell.runtimeIngress(
              {
                kind: "event",
                type: "runtime_session_exited",
                opId: "exit-nonblock-2",
                payload: { runtimeSessionId: identity2.runtimeSessionId, dispatchId: identity2.dispatchId },
              },
              gatedBinding,
            )
          ).outcome,
          "applied",
        );

        denyNextTaskRelease = true;
        await assert.rejects(
          cell.runtimeIngress(
            {
              kind: "event",
              type: "runtime_session_outcome_observed",
              opId: "outcome-nonblock-2",
              payload: {
                runtimeSessionId: identity2.runtimeSessionId,
                dispatchId: identity2.dispatchId,
                outcome: "succeeded",
                exitCode: 0,
                resultRef: `artifact:runtime-result/sha256/${resultSha}`,
                result: {
                  sha256: resultSha,
                  size: Buffer.byteLength(resultBody),
                  mediaType: "text/plain; charset=utf-8",
                },
              },
              resultBody,
            },
            gatedBinding,
          ),
          { code: "authorization_denied" },
        );
        const eventsAfterDenied = makeTaskEventReader({ repoId, rootDir }).read().events;
        assert.equal(
          eventsAfterDenied.filter((event) => event.type === "lease_released").length,
          1,
          "denied task-release authorization must fail closed without releasing the lease",
        );
      } finally {
        releaseAuthGate.resolve();
        await cell.close();
      }
    } finally {
      removeTempRepository(rootDir);
    }
  },
);

test(
  "local runtime exit settlement offloads async task-release authorization from the exclusive write queue",
  { timeout: 60_000 },
  async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settlement-nonblock-local-"));
    const repoId = workspaceId("settlement-nonblock-local");
    const releaseAuthGate = Promise.withResolvers<void>();
    const releaseAuthEntered = Promise.withResolvers<void>();
    let taskReleaseAuthCalls = 0;
    let output: ((chunk: string) => void) | null = null;
    let exit: ((code: number | null) => void) | null = null;

    const interceptedCenter = wrapCenterForTaskRelease(policyTestCenter, async () => {
      taskReleaseAuthCalls += 1;
      releaseAuthEntered.resolve();
      await releaseAuthGate.promise;
      return "allow";
    });

    try {
      initIngressRepo(rootDir, 0);
      provisionPolicyTestRepository(repoId);
      const fence = fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs"));
      seedSettingsEvent({ repoId, rootDir, writerEpochFence: fence });
      const adminBinding = withPolicyGroup(baseBinding, "admin");
      const gatedBinding = bindingWithCenter(adminBinding, interceptedCenter);
      const cell = await openRepoWriterCell(
        {
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "settlement-nonblock-local-owner",
          authorizationCenter: interceptedCenter,
          defaultWriterEpochFence: fence,
          runtimeDaemonRoute: {
            userRoot: path.join(rootDir, ".daemon"),
            daemonId: "settlement-nonblock-local",
            endpoint: path.join(rootDir, ".daemon", "daemon.sock"),
          },
          runtimeInstances: () => [
            {
              schemaVersion: 2,
              instanceId: runtimeDef.instanceId,
              name: "Settlement Nonblock Codex",
              kindId: runtimeDef.kindId,
              installationId: runtimeDef.installationId,
              providerId: runtimeDef.providerId,
              models: [runtimeDef.model],
              defaultModel: runtimeDef.model,
              enabled: true,
              permissionMode: "workspace-write",
              codex: {},
              authMode: runtimeDef.authMode,
              authState: "configured",
              authReadiness: { status: "ready", code: null, hint: null },
              isolationState: "enforced",
            },
          ],
          prepareRuntimeLaunch: async (_instanceId, request) => ({
            definition: runtimeDef,
            installation: {
              installationId: runtimeDef.installationId,
              kindId: runtimeDef.kindId,
              executablePath: "/opt/test/codex",
              version: "1.0.0",
              observedAt: "2026-12-11T00:00:00.000Z",
            },
            executablePath: "/opt/test/codex",
            args: [],
            env: {},
            cwd: request.cwd,
            prompt: request.prompt,
          }),
          runtimeLaunch: (_prepared, persistence) => {
            recordStoppedFixtureContainment(persistence, 4545);
            return {
              pid: 4545,
              onOutput: (listener) => {
                output = listener;
              },
              onErrorOutput: () => undefined,
              onExit: (listener) => {
                exit = listener;
              },
              terminate: () => undefined,
            };
          },
        },
        { close: async () => undefined } as never,
      );

      try {
        const created = await cell.run(
          { kind: "task-create", title: "Local exit settlement non-blocking task", idempotencyKey: "create-local-nb" },
          adminBinding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const taskId = String((created as unknown as { taskId: string }).taskId);
        await cell.settlePendingMaterialization("task-create-local");
        await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
          cell.run({ kind: "doc-submit", paths: [planPath] }, adminBinding),
        );

        const spawned = await cell.spawnRuntime(
          {
            taskId,
            runtimeInstanceId: runtimeDef.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Finish work cleanly",
            dispatchKey: "spawn-local-nb",
          },
          gatedBinding,
        );
        assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
        assert.ok(output !== null && exit !== null, "runtimeLaunch must register output and exit handlers");

        output(
          `${JSON.stringify({ type: "thread.started", thread_id: "local-nb-thread" })}\n` +
            `${JSON.stringify({ type: "item.completed", item: { id: "msg", type: "agent_message", text: "done" } })}\n` +
            `${JSON.stringify({ type: "turn.completed" })}\n`,
        );
        exit(0);

        await releaseAuthEntered.promise;

        const independentWrite = await cell.run(
          {
            kind: "fact-record",
            statement: "Independent write completed while local runtime exit settlement auth was in flight",
            evidenceSource: "test:runtime-settlement-nonblocking-local",
            confidence: "high",
            memoryClass: "semantic",
            memoryTags: [],
          },
          adminBinding,
        );
        assert.equal(
          independentWrite.outcome,
          "applied",
          "local runtime exit settlement must not block independent writes during async authorization",
        );

        releaseAuthGate.resolve();
        await eventually(async () => {
          const events = makeTaskEventReader({ repoId, rootDir }).read().events;
          return (
            events.some((event) => event.type === "runtime_session_outcome_observed") &&
            events.some((event) => event.type === "lease_released")
          );
        }, "local runtime exit settlement to release the task lease");
        assert.equal(taskReleaseAuthCalls, 1);
      } finally {
        releaseAuthGate.resolve();
        await cell.close();
      }
    } finally {
      removeTempRepository(rootDir);
    }
  },
);
