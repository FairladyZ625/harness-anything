// harness-test-tier: integration
import * as taskLifecycleRpcCases from "./task-lifecycle-rpc.cases.ts";
import test, { describe } from "node:test";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentDefinitionSnapshot,
  MIGRATION_IMPORT_SOURCE,
  migrationImportWritePlan,
  sha256Text,
  type ActorIdentity,
} from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskEventStore } from "@harness-anything/storage";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { appendRuntimeWorkerRecord } from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  parseDaemonActionResult,
  parseDaemonReadResult,
} from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { reapLocalZombieSessions } from "../src/daemon-host/runtime-zombie-reaper.ts";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { waitForFixturePublication, acceptedWorkDecision } from "./repo-settings.fixture.ts";
import {
  openGoldenBootstrappedRepoCell as openBootstrappedRepoCell,
  openGoldenBootstrappedRepoCell as openRepoCell,
} from "./fixtures/task-golden-cell.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { realizeTaskPlanFixture, createRealizedTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { MIGRATION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/document-policy-ids.ts";
import type { ArchivedExecutionV0 } from "@harness-anything/kernel/internal/domain/execution.ts";
import {
  resolveTaskRootThreshold,
  resolveTaskWipLimit,
  TASK_ROOT_THRESHOLD_ENV,
  TASK_ROOT_THRESHOLD_SETTING,
  TASK_WIP_LIMIT_ENV,
} from "../src/daemon-host/task-wip-settings.ts";

describe("task-dispatch-recovery.integration.test.ts", () => {
  const repoId = "task-dispatch-recovery",
    definition: AgentDefinitionSnapshot = {
      schema: "agent-definition-snapshot/v1",
      configVersion: 1,
      instanceId: "codex-recovery",
      installationId: "installation-codex",
      kindId: "codex",
      providerId: "openai",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      endpointKind: "custom",
      baseUrlHash: "sha256:289d412cd8961bf0",
      authMode: "api-key",
    },
    installation: RuntimeInstallationWitness = {
      installationId: definition.installationId,
      kindId: definition.kindId,
      executablePath: "/opt/witnessed/codex",
      version: "1.0.0",
      observedAt: "2026-11-07T00:00:00.000Z",
    };

  type Launch = {
    readonly child: ReturnType<typeof spawn>;
    readonly prompt: string;
    output: ((chunk: string, persisted?: boolean) => void) | null;
    exit: ((code: number | null) => void) | null;
  };

  /**
   * #4376: recovering a stopped worker was `ha task start` followed by a separate `ha agent run`.
   * The recovery fence replaces both with one compare-and-dispatch inside the runtime publication
   * write turn of a real RepoCell; every refusal below must leave the dispatch list unchanged.
   */
  for (const budgetCase of [false, "attempts", "per-dispatch", "execution-equal", "execution-below"])
    test(`a stopped dispatch is recovered through the fence; cumulative budget=${budgetCase}`, () =>
      recoveryScenario(budgetCase));

  test("a silent live print runtime stays available for explicit cancellation and recovery", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-zombie-dispatch-recovery-")),
      launches: Launch[] = [];
    let cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>> | null = null;
    try {
      initRepo(root);
      cell = await openBootstrappedRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(root),
        ownerId: repoId,
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user"),
          daemonId: repoId,
          endpoint: path.join(root, ".daemon-user", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Codex Recovery",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => ({
          definition,
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: process.env,
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (request, persistence) => {
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            detached: true,
            stdio: ["pipe", "ignore", "ignore"],
          });
          if (!child.pid) throw new Error("fixture worker child did not expose a pid");
          const pid = child.pid,
            launch: Launch = { child, prompt: request.prompt, output: null, exit: null };
          child.once("exit", () => recordStoppedFixtureContainment(persistence, pid));
          child.unref();
          launches.push(launch);
          return {
            pid,
            onOutput: (listener) => {
              launch.output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              launch.exit = listener;
            },
            terminate: () => {
              stopFixtureGroup(child);
              recordStoppedFixtureContainment(persistence, pid);
            },
            terminateTree: async () => {
              const exited = once(child, "exit");
              stopFixtureGroup(child);
              await exited;
              recordStoppedFixtureContainment(persistence, pid);
            },
          };
        },
      });
      const ceo = withPolicyGroup(
          { actor: { principal: { personId: "person-ceo" }, executor: null }, source: "local" as const },
          "admin",
        ),
        taskId = "task-zombie-recovery",
        executionId = "execution-zombie-recovery",
        created = await cell.run({ kind: "task-create", taskId, title: "Zombie recovery", presetId: "docs-task" }, ceo);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, ceo);
      await realizeTaskPlanFixture(
        root,
        String((created as Record<string, unknown>).packagePath),
        (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, ceo),
        "Zombie recovery",
      );
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, ceo)).outcome, "applied");
      const initial = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Think without printing until the turn completes",
            taskId,
            dispatchKey: "silent-print-runtime",
          },
          ceo,
        ),
        dispatchId = String(initial.dispatchId),
        runtimeSessionId = String(initial.runtimeSessionId),
        originalChild = launches[0]!.child,
        originalPid = originalChild.pid!;
      assert.equal(originalChild.exitCode, null, "the no-output worker remains alive");
      const retained = await reapLocalZombieSessions(cell, ceo, new Date(Date.now() + 10 * 60_000).toISOString());
      assert.deepEqual([...retained], []);
      assert.equal(originalChild.exitCode, null, "silence beyond two minutes does not reap a held worker");

      const originalExit = once(originalChild, "exit");
      await cell.cancelRuntime({ runtimeSessionId }, ceo);
      await originalExit;
      assert.equal(
        originalChild.exitCode !== null || originalChild.signalCode !== null,
        true,
        "runtime cancellation terminates the worker process",
      );
      if (process.platform !== "win32")
        assert.throws(() => process.kill(-originalPid, 0), { code: "ESRCH" }, "the worker process group is gone");

      await waitForArrival(async () => {
        const stopped = await cell!.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
        return stopped.status === "ready" && stopped.rows[0]?.attempt.stopProof === "proven_stopped" ? true : null;
      }, watchDirectoryArrival(root));
      const revision = Number(
          JSON.parse(String((await cell.run({ kind: "task-show", taskId }, ceo)).evidence)).revision,
        ),
        recovered = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Continue after the stopped source dispatch",
            taskId,
            dispatchKey: "recover-after-zombie-reaper",
            recovery: { dispatchId, executionId, expectedVersion: revision },
          },
          ceo,
        );
      assert.equal(typeof recovered.runtimeSessionId, "string");
    } finally {
      await cell?.close();
      for (const launch of launches) stopFixtureGroup(launch.child);
      removeTempRepository(root);
    }
  });

  async function recoveryScenario(budgetCase: boolean | string): Promise<void> {
    const root = mkdtempSync(path.join(tmpdir(), "ha-task-dispatch-recovery-")),
      launches: Launch[] = [];
    const eventually = (check: () => boolean | Promise<boolean>, ..._rest: unknown[]): Promise<void> =>
      waitForArrival(async () => ((await check()) ? true : null), watchDirectoryArrival(root));
    try {
      initRepo(root);
      const tokenBudgetCase = ["per-dispatch", "execution-equal", "execution-below"].includes(String(budgetCase)),
        executionUsageLimit = String(budgetCase).startsWith("execution-") ? 100 : 0,
        secondTokens = budgetCase === "execution-below" ? 39 : 40;
      if (tokenBudgetCase)
        writeFileSync(
          path.join(root, "harness/harness.yaml"),
          `settings:\n  runtime:\n    dispatchUsageLimit: 100\n    executionUsageLimit: ${executionUsageLimit}\n`,
          { flag: "a" },
        );
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(root),
        ownerId: repoId,
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user"),
          daemonId: repoId,
          endpoint: path.join(root, ".daemon-user", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Codex Recovery",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => ({
          definition,
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: process.env,
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (request, persistence) => {
          const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
            detached: true,
            stdio: ["pipe", "ignore", "ignore"],
          });
          if (!child.pid) throw new Error("fixture worker child did not expose a pid");
          const pid = child.pid;
          child.once("exit", () => recordStoppedFixtureContainment(persistence, pid));
          child.unref();
          const launch: Launch = { child, prompt: request.prompt, output: null, exit: null };
          launches.push(launch);
          return {
            pid,
            onOutput: (listener) => {
              launch.output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              launch.exit = listener;
            },
            terminate: () => {
              stopFixtureGroup(child);
              recordStoppedFixtureContainment(persistence, pid);
            },
            terminateTree: async () => {
              stopFixtureGroup(child);
              recordStoppedFixtureContainment(persistence, pid);
            },
          };
        },
      });
      try {
        const taskId = "task-dispatch-recovery",
          executionId = "execution-dispatch-recovery",
          ceo = withPolicyGroup(
            { actor: { principal: { personId: "person-ceo" }, executor: null }, source: "local" as const },
            "admin",
          ),
          outsider = withPolicyGroup(
            { actor: { principal: { personId: "person-outsider" }, executor: null }, source: "local" as const },
            "viewer",
          ),
          dispatches = () =>
            makeTaskEventReader({ repoId, rootDir: root })
              .read()
              .events.filter((event) => event.type === "runtime_dispatch_requested" && event.payload.taskId === taskId)
              .map((event) => String((event.payload as { dispatchId: string }).dispatchId)),
          revision = async () =>
            Number(JSON.parse(String((await cell.run({ kind: "task-show", taskId }, ceo)).evidence)).revision),
          spawnPayload = (dispatchKey: string, recovery?: Record<string, unknown>) => ({
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Continue the stopped work",
            taskId,
            dispatchKey,
            ...(recovery ? { recovery } : {}),
          }),
          stopWorker = async (index: number, dispatchId: string, runtimeSessionId: string) => {
            const launch = launches[index]!,
              records = [
                { type: "thread.started", thread_id: `provider-recovery-${String(index)}` },
                { type: "item.completed", item: { id: "message", type: "agent_message", text: "stopping" } },
                {
                  type: "turn.completed",
                  usage: tokenBudgetCase
                    ? {
                        input_tokens: index === 0 ? 50 : index === 1 ? secondTokens - 10 : 0,
                        output_tokens: index < 2 ? 10 : 0,
                      }
                    : { input_tokens: 1, output_tokens: 1 },
                },
              ];
            for (const event of records)
              appendRuntimeWorkerRecord(root, dispatchId, {
                kind: "provider_event",
                occurredAt: "2026-11-07T12:00:00.000Z",
                event,
              });
            assert.ok(launch.output && launch.exit, "the runtime listeners attach before the provider exits");
            launch.output(records.map((event) => `${JSON.stringify(event)}\n`).join(""), true);
            appendRuntimeWorkerRecord(root, dispatchId, {
              kind: "process_exit",
              occurredAt: "2026-11-07T12:00:01.000Z",
              exitCode: 0,
              signal: null,
            });
            launch.exit(0);
            await outcomeObserved(runtimeSessionId);
            if (tokenBudgetCase) {
              const outcome = makeTaskEventReader({ repoId, rootDir: root })
                .read()
                .events.findLast(
                  (event) =>
                    event.type === "runtime_session_outcome_observed" &&
                    event.payload.runtimeSessionId === runtimeSessionId,
                );
              assert.ok(outcome?.type === "runtime_session_outcome_observed");
              assert.equal(
                outcome.payload.runtimeMetrics?.totalTokens,
                index === 0 ? 60 : index === 1 ? secondTokens : 0,
              );
            }
          },
          // The worker process ends without any provider output reaching the daemon.
          vanishWorker = async (index: number, dispatchId: string, runtimeSessionId: string) => {
            const launch = launches[index]!;
            assert.ok(launch.exit, "the runtime exit listener attaches before the provider exits");
            appendRuntimeWorkerRecord(root, dispatchId, {
              kind: "process_exit",
              occurredAt: "2026-11-07T12:00:01.000Z",
              exitCode: 0,
              signal: null,
            });
            launch.exit(0);
            await outcomeObserved(runtimeSessionId);
          },
          outcomeObserved = async (runtimeSessionId: string) => {
            await eventually(async () => {
              const outcomeAccepted = makeTaskEventReader({ repoId, rootDir: root })
                  .read()
                  .events.some(
                    (event) =>
                      event.type === "runtime_session_outcome_observed" &&
                      event.payload.runtimeSessionId === runtimeSessionId,
                  ),
                task = JSON.parse(String((await cell.run({ kind: "task-show", taskId }, ceo)).evidence));
              return outcomeAccepted && !task.lease;
            });
          };

        const created = await cell.run(
          { kind: "task-create", taskId, title: "Dispatch recovery", presetId: "docs-task" },
          ceo,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, ceo);
        await realizeTaskPlanFixture(
          root,
          String((created as Record<string, unknown>).packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, ceo),
          "Dispatch recovery",
        );
        assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, ceo)).outcome, "applied");
        const first = await cell.spawnRuntime(spawnPayload("first-dispatch"), ceo),
          firstDispatchId = String(first.dispatchId);
        assert.deepEqual(dispatches(), [firstDispatchId]);

        // A live source is not recoverable: its process still owns the execution.
        await assert.rejects(
          cell.spawnRuntime(
            spawnPayload("live-key", { dispatchId: firstDispatchId, executionId, expectedVersion: await revision() }),
            ceo,
          ),
          { code: "dispatch_recovery_source_live" },
        );
        await stopWorker(0, firstDispatchId, String(first.runtimeSessionId));
        const stoppedRevision = await revision();

        // The two-step path is gone: a second dispatch of the same execution must name the stopped one.
        await assert.rejects(cell.spawnRuntime(spawnPayload("plain-redispatch"), ceo), {
          code: "dispatch_recovery_fence_required",
        });
        await assert.rejects(
          cell.spawnRuntime(
            spawnPayload("stale-key", {
              dispatchId: firstDispatchId,
              executionId,
              expectedVersion: stoppedRevision - 1,
            }),
            ceo,
          ),
          (error: Error & { code?: string }) =>
            error.code === "dispatch_recovery_stale_revision" &&
            error.message.includes(`"revision":${String(stoppedRevision)}`),
        );
        await assert.rejects(
          cell.spawnRuntime(
            spawnPayload("execution-key", {
              dispatchId: firstDispatchId,
              executionId: "execution-elsewhere",
              expectedVersion: stoppedRevision,
            }),
            ceo,
          ),
          { code: "dispatch_recovery_execution_changed" },
        );
        await assert.rejects(
          cell.spawnRuntime(
            spawnPayload("source-key", {
              dispatchId: "dispatch_000000000000000000000000",
              executionId,
              expectedVersion: stoppedRevision,
            }),
            ceo,
          ),
          { code: "dispatch_recovery_source_mismatch" },
        );
        await assert.rejects(
          cell.spawnRuntime(
            spawnPayload("outsider-key", {
              dispatchId: firstDispatchId,
              executionId,
              expectedVersion: stoppedRevision,
            }),
            outsider,
          ),
          { code: "authorization_denied" },
        );
        assert.deepEqual(dispatches(), [firstDispatchId], "every refusal leaves the dispatch list unchanged");

        const fence = { dispatchId: firstDispatchId, executionId, expectedVersion: stoppedRevision },
          recovered = await cell.spawnRuntime(spawnPayload("ceo-recovery-1", fence), ceo),
          recoveredDispatchId = String(recovered.dispatchId),
          recovery = recovered.recovery as Record<string, unknown>;
        assert.equal(recovery.schema, "task-dispatch-recovery/v1");
        assert.equal(recovery.sourceDispatchId, firstDispatchId);
        assert.equal(recovery.dispatchId, recoveredDispatchId);
        assert.equal(recovery.replayed, false);
        const progress = launches[1]!.prompt.match(/<runtime-progress>[\s\S]*?<\/runtime-progress>/u)?.[0];
        assert.ok(progress, launches[1]!.prompt);
        assert.ok(Buffer.byteLength(progress, "utf8") <= 2048);
        assert.match(progress, /HEAD: [a-f0-9]+ /u);
        assert.match(progress, /Task lifecycle node: implementation/u);
        assert.match(progress, /Last attempt: worker_stop/u);
        assert.deepEqual(dispatches(), [firstDispatchId, recoveredDispatchId]);
        const leased = JSON.parse(String((await cell.run({ kind: "task-show", taskId }, ceo)).evidence));
        assert.equal(leased.lease.executionId, executionId, "the recovery rejoins the same execution");
        assert.equal(leased.lease.actor.executor.id, `runtime-session:${String(recovered.runtimeSessionId)}`);

        // An unknown first receipt is retried with the same key: same dispatch, no second worker.
        const replayed = await cell.spawnRuntime(spawnPayload("ceo-recovery-1", fence), ceo);
        assert.equal(replayed.dispatchId, recoveredDispatchId);
        assert.equal(replayed.runtimeSessionId, recovered.runtimeSessionId);
        assert.equal((replayed.recovery as Record<string, unknown>).replayed, true);
        assert.deepEqual(dispatches(), [firstDispatchId, recoveredDispatchId]);
        // The replay answers with the original operation's durable receipt, and both receipts pass
        // the result validator the daemon's repo.agentRuntime.spawn RPC applies before replying.
        assert.equal(replayed.opId, recovered.opId, JSON.stringify(replayed));
        assert.equal(replayed.status, "accepted_durable", JSON.stringify(replayed));
        parseDaemonActionResult("repo.agentRuntime.spawn", recovered);
        parseDaemonActionResult("repo.agentRuntime.spawn", replayed);
        // The same key with a different request is a conflict, not a retry.
        await assert.rejects(
          cell.spawnRuntime(spawnPayload("ceo-recovery-1", { ...fence, executionId: "execution-elsewhere" }), ceo),
          { code: "idempotency_key_conflict" },
        );
        assert.deepEqual(dispatches(), [firstDispatchId, recoveredDispatchId]);

        // A second controller that still believes the first dispatch is the last one is refused even
        // after the recovered worker stops too: on main its plain `agent run` dispatched again.
        await stopWorker(1, recoveredDispatchId, String(recovered.runtimeSessionId));
        await assert.rejects(
          cell.spawnRuntime(
            spawnPayload("ceo-recovery-2", {
              dispatchId: firstDispatchId,
              executionId,
              expectedVersion: await revision(),
            }),
            ceo,
          ),
          (error: Error & { code?: string }) =>
            error.code === "dispatch_recovery_superseded" && error.message.includes(recoveredDispatchId),
        );
        assert.deepEqual(dispatches(), [firstDispatchId, recoveredDispatchId], "no double dispatch");

        if (budgetCase) {
          // F3: the production setting alone selects the cumulative policy. At equality,
          // refuse the third attempt; below it or disabled, admit through the sixth.
          // F2: the per-dispatch setting never becomes the Execution ceiling.
          const limit = budgetCase === "execution-equal" ? 2 : 6;
          let latestDispatchId = recoveredDispatchId;
          for (let index = 2; index < limit; index += 1) {
            const next = await cell.spawnRuntime(
              spawnPayload(`budget-${index}`, {
                dispatchId: latestDispatchId,
                executionId,
                expectedVersion: await revision(),
              }),
              ceo,
            );
            latestDispatchId = String(next.dispatchId);
            await stopWorker(index, latestDispatchId, String(next.runtimeSessionId));
          }
          const before = dispatches();
          await assert.rejects(
            cell.spawnRuntime(
              spawnPayload("budget-over-limit", {
                dispatchId: latestDispatchId,
                executionId,
                expectedVersion: await revision(),
              }),
              ceo,
            ),
            (error: Error & { code?: string }) =>
              error.code === "execution_budget_exceeded" &&
              (budgetCase !== "execution-equal" || /2\/6 attempts, 100\/100 reported tokens/u.test(error.message)),
          );
          assert.equal(launches.length, limit);
          assert.deepEqual(dispatches(), before, "the refused attempt appends no dispatch");
          // F1: review observes the submitted work; it is not another implementation attempt.
          // Exercise the same canonical ingress the closeout-reviewer dispatch uses at the ceiling.
          const source = makeTaskEventReader({ repoId, rootDir: root })
              .read()
              .events.find((event) => event.type === "runtime_dispatch_requested" && event.payload.taskId === taskId)!,
            dispatchKey = "review-at-implementation-ceiling",
            hash = createHash("sha256").update(`${repoId}\0${dispatchKey}`).digest("hex"),
            reviewerDispatchId = `dispatch_${hash.slice(0, 24)}`,
            receipt = await cell.runtimeIngress(
              {
                kind: "event",
                type: "runtime_dispatch_requested",
                opId: "review-at-implementation-ceiling",
                payload: {
                  ...source.payload,
                  dispatchKey,
                  dispatchId: reviewerDispatchId,
                  runtimeSessionId: `runtime_${hash.slice(24, 48)}`,
                  attemptGroupId: reviewerDispatchId,
                  attemptIndex: 0,
                  role: "reviewer",
                },
              },
              ceo,
            );
          assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
          assert.deepEqual(dispatches(), [...before, reviewerDispatchId]);
          return;
        }

        // The task left `active` after the comparison was read: the recovery is refused.
        const parked = await cell.run(
          { kind: "task-transition", taskId, status: "blocked", reason: "Owner holds the task" },
          ceo,
        );
        assert.equal(parked.outcome, "applied", JSON.stringify(parked));
        await assert.rejects(
          cell.spawnRuntime(
            spawnPayload("ceo-recovery-3", {
              dispatchId: recoveredDispatchId,
              executionId,
              expectedVersion: await revision(),
            }),
            ceo,
          ),
          (error: Error & { code?: string }) =>
            error.code === "dispatch_recovery_task_changed" && error.message.includes('"status":"blocked"'),
        );
        assert.deepEqual(dispatches(), [firstDispatchId, recoveredDispatchId]);
        const resumed = await cell.run(
          { kind: "task-transition", taskId, status: "active", reason: "Owner released the hold" },
          ceo,
        );
        assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));

        // A source whose end is not settled (its worker vanished without a provider result) is not
        // recoverable: "unknown" fails closed instead of guessing the worker stopped.
        const third = await cell.spawnRuntime(
            spawnPayload("ceo-recovery-4", {
              dispatchId: recoveredDispatchId,
              executionId,
              expectedVersion: await revision(),
            }),
            ceo,
          ),
          thirdDispatchId = String(third.dispatchId);
        await vanishWorker(2, thirdDispatchId, String(third.runtimeSessionId));
        await assert.rejects(
          cell.spawnRuntime(
            spawnPayload("ceo-recovery-5", {
              dispatchId: thirdDispatchId,
              executionId,
              expectedVersion: await revision(),
            }),
            ceo,
          ),
          (error: Error & { code?: string }) =>
            error.code === "dispatch_recovery_source_unsettled" && error.message.includes(thirdDispatchId),
        );
        assert.deepEqual(dispatches(), [firstDispatchId, recoveredDispatchId, thirdDispatchId]);
      } finally {
        await cell.close();
      }
    } finally {
      for (const launch of launches) stopFixtureGroup(launch.child);
      removeTempRepository(root);
    }
  }

  function stopFixtureGroup(child: ReturnType<typeof spawn>): void {
    if (!child.pid) return;
    try {
      if (process.platform === "win32") process.kill(child.pid, "SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }

  function initRepo(root: string): void {
    cloneGoldenGitRepo(root, { variant: "basic" });
    mkdirSync(path.join(root, "harness"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: task-dispatch-recovery\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    writeFileSync(
      path.join(root, "harness/people.yaml"),
      `${JSON.stringify({ schema: "harness-people/v1", people: [{ personId: "owner", displayName: "Owner", roles: ["owner"], credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(4376) }] }], roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write"] }] }, null, 2)}\n`,
    );
    git("add", "harness");
    git("commit", "-qm", "fixture");
  }
});

describe("task-wip.integration.test.ts", () => {
  const actor: ActorIdentity = { principal: { personId: "person-wip" }, executor: null } as const;
  type Cell = Awaited<ReturnType<typeof openRepoCell>>;

  test("the execution WIP gate hard-rejects at the limit and never holds closeout backfill (kty-web deadlock)", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-wip-deadlock-"));
    const previous = process.env[TASK_WIP_LIMIT_ENV];
    process.env[TASK_WIP_LIMIT_ENV] = "2";
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("task-wip-deadlock"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-wip-deadlock",
        now: () => "2026-08-16T00:00:00.000Z",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      for (const [taskId, title] of [
        ["task_OCC_A", "Occupant A"],
        ["task_OCC_B", "Occupant B"],
        ["task_FRESH", "Fresh work"],
        ["task_BACKFILL", "Closeout backfill"],
      ] as const)
        await createReadyTask(cell, rootDir, taskId, title);
      // A migrated archived execution with a recorded submission is canonical delivery evidence:
      // the work is already done and the task exists only to write it off.
      const backfillPackage = await packagePathOf(cell, "task_BACKFILL");
      await cell.close();
      cell = undefined;
      await appendMigratedExecution(
        rootDir,
        "task-wip-deadlock",
        "task_BACKFILL",
        `${backfillPackage}/executions/exe_legacy.md`,
      );
      cell = await openRepoCell({
        repoId: workspaceId("task-wip-deadlock"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-wip-deadlock",
        now: () => "2026-08-16T00:00:00.000Z",
      });
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_OCC_A", executionId: "exe_occ_a" }, binding)).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            { kind: "task-transition", taskId: "task_OCC_B", status: "blocked", reason: "Occupying" },
            binding,
          )
        ).outcome,
        "applied",
      );
      // The worktable is now exactly full (2/2): new work is hard-rejected, preview and apply agree.
      const fresh = await cell.run({ kind: "task-start", taskId: "task_FRESH", executionId: "exe_fresh" }, binding);
      assert.equal(fresh.outcome, "op_rejected");
      assert.equal(fresh.code, "task_wip_limit_reached");
      assert.deepEqual(fresh.diagnostic, { kind: "failure", code: "task_wip_limit_reached" });
      const preview = await cell.run(
        { kind: "task-start", taskId: "task_FRESH", executionId: "exe_fresh", dryRun: true },
        binding,
      );
      assert.equal(preview.outcome, "op_rejected");
      assert.equal(preview.code, "task_wip_limit_reached");
      const settledFresh = await cell.run({ kind: "task-settle", taskId: "task_FRESH" }, binding);
      assert.equal(settledFresh.outcome, "op_rejected");
      assert.equal(settledFresh.code, "task_wip_limit_reached", "settle must reuse task-start admission");
      // The same transition surface cannot bypass the gate.
      const sideways = await cell.run(
        { kind: "task-transition", taskId: "task_FRESH", status: "active", reason: "Bypass" },
        binding,
      );
      assert.equal(sideways.outcome, "op_rejected");
      assert.equal(sideways.code, "invalid_transition");
      // THE DEADLOCK: at a full worktable, starting the closeout backfill must still work.
      const backfill = await cell.run(
        { kind: "task-start", taskId: "task_BACKFILL", executionId: "exe_backfill" },
        binding,
      );
      assert.equal(backfill.outcome, "applied", JSON.stringify(backfill));
      // Work that reduces WIP stays open at the limit: cancel, park (occupy-to-occupy), and lease release.
      assert.equal(
        (
          await cell.run(
            {
              kind: "task-transition",
              taskId: "task_FRESH",
              status: "cancelled",
              force: true,
              reason: "Write-down at a full worktable",
            },
            binding,
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (await cell.run({ kind: "task-release", taskId: "task_OCC_A", reason: "Freeing the slot" }, binding)).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            { kind: "task-transition", taskId: "task_OCC_A", status: "blocked", reason: "Parking for review" },
            binding,
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            { kind: "task-archive", taskId: "task_FRESH", reason: "Cancelled work leaves the worktable" },
            binding,
          )
        ).outcome,
        "applied",
      );
    } finally {
      if (previous === undefined) delete process.env[TASK_WIP_LIMIT_ENV];
      else process.env[TASK_WIP_LIMIT_ENV] = previous;
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("the limit is configurable from settings.tasks.wipLimit and overridden by the environment", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-wip-settings-"));
    const previous = process.env[TASK_WIP_LIMIT_ENV];
    delete process.env[TASK_WIP_LIMIT_ENV];
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(
        path.join(rootDir, "harness/harness.yaml"),
        "layout:\n  authoredRoot: harness\nsettings:\n  tasks:\n    wipLimit: 1\n",
      );
      const open = () =>
        openRepoCell({
          repoId: workspaceId("task-wip-settings"),
          rootDir: canonicalRoot(rootDir),
          ownerId: "task-wip-settings",
          now: () => "2026-08-16T00:00:00.000Z",
        });
      cell = await open();
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      assert.deepEqual(resolveTaskWipLimit({ tasks: { wipLimit: 1, rootThreshold: 3 } }), {
        limit: 1,
        label: "settings.tasks.wipLimit",
      });
      for (const taskId of ["task_ONE", "task_TWO", "task_THREE"]) await createReadyTask(cell, rootDir, taskId, taskId);
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_ONE", executionId: "exe_one" }, binding)).outcome,
        "applied",
      );
      const project = await cell.run({ kind: "task-start", taskId: "task_TWO", executionId: "exe_two" }, binding);
      assert.equal(project.outcome, "op_rejected");
      assert.equal(project.code, "task_wip_limit_reached");
      assert.deepEqual(project.diagnostic, { kind: "failure", code: "task_wip_limit_reached" });
      const raised = await cell.run(
        { kind: "settings-update", wipLimit: 3, idempotencyKey: "raise-task-wip-limit" },
        binding,
      );
      assert.equal(raised.outcome, "applied");
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_TWO", executionId: "exe_two" }, binding)).outcome,
        "applied",
      );
      process.env[TASK_WIP_LIMIT_ENV] = "0";
      await cell.close();
      cell = await open();
      const invalid = await cell.run({ kind: "task-start", taskId: "task_THREE", executionId: "exe_three" }, binding);
      assert.equal(invalid.outcome, "op_rejected");
      assert.equal(invalid.code, "task_wip_limit_invalid");
      assert.deepEqual(invalid.diagnostic, { kind: "failure", code: "task_wip_limit_invalid" });
      delete process.env[TASK_WIP_LIMIT_ENV];
      const invalidSetting = await cell.run(
        { kind: "settings-update", wipLimit: 0, idempotencyKey: "invalid-task-wip-limit" },
        binding,
      );
      assert.equal(invalidSetting.outcome, "op_rejected");
      assert.equal(invalidSetting.code, "invalid_command");
    } finally {
      if (previous === undefined) delete process.env[TASK_WIP_LIMIT_ENV];
      else process.env[TASK_WIP_LIMIT_ENV] = previous;
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("a standard task becomes a visible structure-derived root without rewriting taskClass", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-root-derive-"));
    const previousLimit = process.env[TASK_WIP_LIMIT_ENV],
      previousThreshold = process.env[TASK_ROOT_THRESHOLD_ENV];
    process.env[TASK_WIP_LIMIT_ENV] = "1";
    delete process.env[TASK_ROOT_THRESHOLD_ENV];
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(
        path.join(rootDir, "harness/harness.yaml"),
        "layout:\n  authoredRoot: harness\nsettings:\n  tasks:\n    wipLimit: 1\n    rootThreshold: 3\n",
      );
      const open = () =>
        openRepoCell({
          repoId: workspaceId("task-root-derive"),
          rootDir: canonicalRoot(rootDir),
          ownerId: "task-root-derive",
          now: () => "2026-08-20T00:00:00.000Z",
        });
      cell = await open();
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      for (const [taskId, title] of [
        ["task_ROOT_3", "Three children"],
        ["task_ROOT_2", "Two children"],
        ["task_ROOT_4", "Four children"],
      ] as const)
        await createReadyTask(cell, rootDir, taskId, title);
      for (const [parentTaskId, count] of [
        ["task_ROOT_3", 3],
        ["task_ROOT_2", 2],
        ["task_ROOT_4", 4],
      ] as const)
        for (let index = 0; index < count; index++)
          await createReadyTask(cell, rootDir, `${parentTaskId}_CHILD_${index}`, `Child ${index}`, { parentTaskId });
      assert.deepEqual(resolveTaskRootThreshold({ tasks: { wipLimit: 1, rootThreshold: 3 } }), {
        threshold: 3,
        label: TASK_ROOT_THRESHOLD_SETTING,
      });
      const shown = evidence(await cell.run({ kind: "task-show", taskId: "task_ROOT_3" }, binding));
      assert.equal(
        (shown.task as { readonly taskClass: string }).taskClass,
        "standard",
        "derived root never writes taskClass",
      );
      assert.deepEqual(shown.rootAssessment, { isRoot: true, reason: "derived", directChildCount: 3, threshold: 3 });
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_ROOT_2", executionId: "exe_root_2" }, binding)).outcome,
        "applied",
      );
      const three = await cell.run({ kind: "task-start", taskId: "task_ROOT_3", executionId: "exe_root_3" }, binding);
      assert.equal(
        three.outcome,
        "op_rejected",
        "a container with three children occupies the worktable once it executes",
      );
      assert.equal(three.code, "task_wip_limit_reached");
      assert.deepEqual(
        evidence(await cell.run({ kind: "task-show", taskId: "task_ROOT_3" }, binding)).rootAssessment,
        { isRoot: true, reason: "derived", directChildCount: 3, threshold: 3 },
        "the rejected start leaves the pure container a derived root",
      );
      const raisedThreshold = await cell.run(
        { kind: "settings-update", rootThreshold: 5, idempotencyKey: "raise-root-threshold" },
        binding,
      );
      assert.equal(raisedThreshold.outcome, "applied");
      const four = await cell.run({ kind: "task-start", taskId: "task_ROOT_4", executionId: "exe_root_4" }, binding);
      assert.equal(four.outcome, "op_rejected", "4 children occupies again after threshold is raised to 5");
      assert.equal(four.code, "task_wip_limit_reached");
      assert.deepEqual(four.diagnostic, { kind: "failure", code: "task_wip_limit_reached" });
      process.env[TASK_ROOT_THRESHOLD_ENV] = "invalid";
      await cell.close();
      cell = await open();
      const invalid = await cell.run({ kind: "task-start", taskId: "task_ROOT_4", executionId: "exe_root_4" }, binding);
      assert.equal(invalid.outcome, "op_rejected");
      assert.equal(invalid.code, "task_root_threshold_invalid");
      delete process.env[TASK_ROOT_THRESHOLD_ENV];
      const invalidSetting = await cell.run(
        { kind: "settings-update", rootThreshold: 0, idempotencyKey: "invalid-root-threshold" },
        binding,
      );
      assert.equal(invalidSetting.outcome, "op_rejected");
      assert.equal(invalidSetting.code, "invalid_command");
    } finally {
      if (previousLimit === undefined) delete process.env[TASK_WIP_LIMIT_ENV];
      else process.env[TASK_WIP_LIMIT_ENV] = previousLimit;
      if (previousThreshold === undefined) delete process.env[TASK_ROOT_THRESHOLD_ENV];
      else process.env[TASK_ROOT_THRESHOLD_ENV] = previousThreshold;
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("task list exposes active package metadata and excludes archived packages from the worktable", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-wip-projection-"));
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("task-wip-projection"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-wip-projection",
        now: () => "2026-08-16T00:00:00.000Z",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      await createReadyTask(cell, rootDir, "task_STD", "Standard work");
      await createReadyTask(cell, rootDir, "task_WORK", "Work container", { taskClass: "work" });
      await createReadyTask(cell, rootDir, "task_ARCHIVED", "Retired work");
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_STD", executionId: "exe_std" }, binding)).outcome,
        "applied",
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_WORK", executionId: "exe_work" }, binding)).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            { kind: "task-transition", taskId: "task_ARCHIVED", status: "blocked", reason: "Stale" },
            binding,
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            { kind: "task-archive", taskId: "task_ARCHIVED", reason: "Retired from the worktable" },
            binding,
          )
        ).outcome,
        "applied",
      );
      const listed = evidence(await cell.run({ kind: "task-list" }, binding));
      const rows = listed.rows as readonly {
        readonly taskId: string;
        readonly status: string;
        readonly taskClass: string;
        readonly packageDisposition: string;
      }[];
      const byTask = new Map(rows.map((row) => [row.taskId, row]));
      assert.equal(byTask.get("task_STD")?.taskClass, "standard");
      assert.equal(byTask.get("task_STD")?.packageDisposition, "active");
      assert.equal(byTask.get("task_WORK")?.taskClass, "work");
      assert.equal(byTask.has("task_ARCHIVED"), false);
      // The gate's counting criteria, recomputed only from visible worktable rows: 1 occupying slot.
      const occupying = rows.filter(
        (row) =>
          ["active", "blocked", "in_review"].includes(row.status) &&
          row.packageDisposition === "active" &&
          row.taskClass === "standard",
      );
      assert.deepEqual(
        occupying.map((row) => row.taskId),
        ["task_STD"],
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("a released active task returns to planned while held leases and stale writers reject", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-return-planned-"));
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("task-return-planned"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-return-planned",
        now: () => "2026-08-30T00:00:00.000Z",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
        taskId = "task_RETURN_PLANNED";
      await createReadyTask(cell, rootDir, taskId, "Return released work to planning");
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: "exe_return_planned" }, binding)).outcome,
        "applied",
      );
      const held = await cell.run(
        { kind: "task-transition", taskId, status: "planned", reason: "Scope needs replanning" },
        binding,
      );
      assert.equal(held.outcome, "op_rejected");
      assert.equal(held.code, "invalid_transition");
      assert.deepEqual(held.diagnostic, { kind: "failure", code: "invalid_transition" });

      const released = await cell.run(
        { kind: "task-release", taskId, reason: "No worker remains; return scope to planning" },
        binding,
      );
      assert.equal(released.outcome, "applied");
      assert.equal(
        (released.next as readonly { readonly command?: string }[] | undefined)?.[0]?.command,
        `ha task start ${taskId}`,
      );

      const expectedVersion = released.revision,
        attempts = await Promise.all([
          cell.run(
            {
              kind: "task-transition",
              taskId,
              status: "planned",
              reason: "Owner returned orphaned work to planning",
              expectedVersion,
            },
            binding,
          ),
          cell.run(
            {
              kind: "task-transition",
              taskId,
              status: "planned",
              reason: "Concurrent return to planning",
              expectedVersion,
            },
            binding,
          ),
        ]),
        applied = attempts.filter((receipt) => receipt.outcome === "applied"),
        rejected = attempts.filter((receipt) => receipt.outcome === "op_rejected");
      assert.equal(applied.length, 1, JSON.stringify(attempts));
      assert.equal(rejected.length, 1, JSON.stringify(attempts));
      assert.equal(rejected[0]?.code, "invalid_transition");
      assert.equal(
        (
          JSON.parse(String((await cell.run({ kind: "task-show", taskId }, binding)).evidence)) as {
            readonly task: { readonly status: string };
          }
        ).task.status,
        "planned",
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("taskClass=long_running work never occupies the execution worktable, even mid-flight", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-wip-long-running-"));
    const previous = process.env[TASK_WIP_LIMIT_ENV];
    process.env[TASK_WIP_LIMIT_ENV] = "1";
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("task-wip-long-running"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-wip-long-running",
        now: () => "2026-08-16T00:00:00.000Z",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      await createReadyTask(cell, rootDir, "task_OCC", "Occupant");
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_OCC", executionId: "exe_occ" }, binding)).outcome,
        "applied",
      );
      // The migration path the live carrier will take: amend an existing task into the class.
      await createReadyTask(cell, rootDir, "task_RESIDENT", "Resident ledger");
      assert.equal(
        (
          await cell.run(
            { kind: "task-amend", taskId: "task_RESIDENT", patches: [{ field: "taskClass", value: "long_running" }] },
            binding,
          )
        ).outcome,
        "applied",
      );
      await createReadyTask(cell, rootDir, "task_NATIVE", "Native resident", { taskClass: "long_running" });
      // The worktable is full at 1/1 with natural-endpoint work; resident work still runs.
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_RESIDENT", executionId: "exe_resident" }, binding)).outcome,
        "applied",
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_NATIVE", executionId: "exe_native" }, binding)).outcome,
        "applied",
      );
      await createReadyTask(cell, rootDir, "task_FRESH", "Fresh work");
      const rejected = await cell.run({ kind: "task-start", taskId: "task_FRESH", executionId: "exe_fresh" }, binding);
      assert.equal(rejected.outcome, "op_rejected");
      assert.equal(rejected.code, "task_wip_limit_reached");
      const listed = evidence(await cell.run({ kind: "task-list" }, binding));
      const rows = listed.rows as readonly {
        readonly taskId: string;
        readonly status: string;
        readonly taskClass: string;
        readonly packageDisposition: string;
      }[];
      const byTask = new Map(rows.map((row) => [row.taskId, row]));
      assert.equal(byTask.get("task_RESIDENT")?.taskClass, "long_running");
      assert.equal(byTask.get("task_RESIDENT")?.status, "active");
      assert.equal(byTask.get("task_NATIVE")?.taskClass, "long_running");
      assert.equal(byTask.get("task_NATIVE")?.status, "active");
      assert.deepEqual(
        rows
          .filter(
            (row) =>
              ["active", "blocked", "in_review"].includes(row.status) &&
              row.packageDisposition === "active" &&
              row.taskClass === "standard",
          )
          .map((row) => row.taskId),
        ["task_OCC"],
      );
    } finally {
      if (previous === undefined) delete process.env[TASK_WIP_LIMIT_ENV];
      else process.env[TASK_WIP_LIMIT_ENV] = previous;
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  async function packagePathOf(cell: Cell, taskId: string): Promise<string> {
    const shown = (await cell.run(
      { kind: "task-show", taskId },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as {
      readonly evidence: string;
    };
    return String((JSON.parse(shown.evidence) as { readonly packagePath: string }).packagePath);
  }

  async function createReadyTask(
    cell: Cell,
    rootDir: string,
    taskId: string,
    title: string,
    options: { readonly taskClass?: "work" | "long_running"; readonly parentTaskId?: string } = {},
  ): Promise<void> {
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const decisionRef = options.taskClass === "work" ? await acceptedWorkDecision(cell, binding, taskId) : undefined;
    await createRealizedTaskPlanFixture(
      rootDir,
      async () => {
        const created = await cell.run(
          { kind: "task-create", taskId, title, ...options, ...(decisionRef === undefined ? {} : { decisionRef }) },
          binding,
        );
        await waitForFixturePublication(cell, created.opId, binding);
        return created;
      },
      (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      title,
    );
  }

  async function appendMigratedExecution(
    rootDir: string,
    repoId: string,
    taskId: string,
    documentPath: string,
  ): Promise<void> {
    const store = makeTaskEventStore({ repoId, rootDir });
    const execution: ArchivedExecutionV0 = {
      schema: "archived-execution/v1",
      generation: "v0",
      migratedFrom: "exe_legacy",
      executionId: "exe_legacy",
      taskId,
      nodeId: "implementation",
      iteration: 0,
      state: "submitted",
      actor: { principal: { personId: "person-wip" }, executor: null },
      claimedAt: "2026-01-01T00:00:00.000Z",
      submittedAt: "2026-01-02T00:00:00.000Z",
      closedAt: null,
      sessionBindings: [],
      outputs: [],
      submission: null,
      archivedSubmission: {
        completionClaim: "Delivered before the ledger existed",
        deliverables: [],
        evidenceRefs: [],
        verificationNotes: [],
        knownGaps: [],
        residualRisks: [],
      },
    };
    const body = `${JSON.stringify(execution, null, 2)}\n`,
      sha = sha256Text(body),
      opId = `migration-${sha256Text(`execution\0exe_legacy`).slice(0, 26)}`;
    const event = {
      schema: "migration-import-event/v1" as const,
      eventId: `event-${sha256Text(opId)}`,
      workspaceRevision: (store.readHead()?.revision ?? 0) + 1,
      opId,
      type: "entity_migrated" as const,
      actor: { principal: { personId: "person-wip" }, executor: null },
      source: MIGRATION_IMPORT_SOURCE,
      occurredAt: "2026-01-02T00:00:00.000Z",
      payload: {
        migratedFrom: "exe_legacy",
        generation: "v0" as const,
        entity: {
          kind: "execution" as const,
          execution,
          documentClaim: {
            path: documentPath,
            sha256: sha,
            size: Buffer.byteLength(body),
            mediaType: "application/json",
            policyId: MIGRATION_DOCUMENT_POLICY_ID,
          },
        },
      },
    };
    store.append({
      event,
      plan: migrationImportWritePlan(event),
      blobs: [{ sha256: sha, size: Buffer.byteLength(body), mediaType: "application/json", body }],
    });
    await store.drain();
  }

  function evidence(receipt: Awaited<ReturnType<Cell["run"]>>): Record<string, unknown> {
    return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
  }

  function initRepo(rootDir: string): void {
    cloneGoldenGitRepo(rootDir, { variant: "basic" });
  }

  test("the served WIP snapshot passes the same protocol validator the GUI client uses, root or no root", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-wip-contract-"));
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("task-wip-contract"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-wip-contract",
        now: () => "2026-09-14T00:00:00.000Z",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      // Contrast 1 — no root: a leaf-only worktable serves a snapshot that validates.
      await createReadyTask(cell, rootDir, "task_LEAF", "Leaf work");
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task_LEAF", executionId: "exe_leaf" }, binding)).outcome,
        "applied",
      );
      const noRoots = await cell.read("repo.tasks.wip");
      assert.deepEqual(noRoots.roots, []);
      assert.deepEqual(parseDaemonReadResult("repo.tasks.wip", noRoots), noRoots);
      // A declared root (work container) and a derived root (three children, never executed).
      await createReadyTask(cell, rootDir, "task_WORK", "Work container", { taskClass: "work" });
      assert.equal(
        (
          await cell.run(
            { kind: "task-transition", taskId: "task_WORK", status: "blocked", reason: "Parking the container" },
            binding,
          )
        ).outcome,
        "applied",
      );
      await createReadyTask(cell, rootDir, "task_DERIVED", "Derived container");
      for (let index = 0; index < 3; index++)
        await createReadyTask(cell, rootDir, `task_DERIVED_CHILD_${index}`, `Child ${index}`, {
          parentTaskId: "task_DERIVED",
        });
      assert.equal(
        (
          await cell.run(
            { kind: "task-transition", taskId: "task_DERIVED", status: "blocked", reason: "Parking the container" },
            binding,
          )
        ).outcome,
        "applied",
      );
      // Contrast 2 — legit roots: the producer's four-field root rows validate through the same
      // parser. This is the row the old exact-key-count check rejected as invalid_result. The
      // projection serves status groups in taskId order, so the rows are compared sorted.
      const withRoots = await cell.read("repo.tasks.wip");
      assert.deepEqual(
        [...withRoots.roots].sort((left, right) => left.taskId.localeCompare(right.taskId)),
        [
          { taskId: "task_DERIVED", reason: "derived", directChildCount: 3, threshold: 3 },
          { taskId: "task_WORK", reason: "declared", directChildCount: 0, threshold: 3 },
        ],
      );
      assert.deepEqual(parseDaemonReadResult("repo.tasks.wip", withRoots), withRoots);
      // Contrast 3 — forward-compat: self-describing extension fields pass at every level. A newer
      // daemon's extras are ignored by the client instead of bouncing as invalid_result.
      const extended = {
        ...withRoots,
        schema: "task-wip/v2",
        counted: withRoots.counted.map((row) => ({ ...row, annotation: "newer-daemon" })),
        roots: withRoots.roots.map((row) => ({ ...row, diagnostic: { deferred: 1 } })),
      };
      assert.deepEqual(parseDaemonReadResult("repo.tasks.wip", extended), extended);
      // Contrast 4 — fail closed: a missing required field is still refused, extra keys or not.
      const { threshold: _threshold, ...missingField } = extended;
      assert.throws(() => parseDaemonReadResult("repo.tasks.wip", missingField), /task WIP fields/u);
      const missingRowField = {
        ...withRoots,
        roots: [{ taskId: "task_DERIVED", reason: "derived", directChildCount: 3 }],
      };
      assert.throws(() => parseDaemonReadResult("repo.tasks.wip", missingRowField), /task WIP snapshot/u);
      // Contrast 5 — an invalid required value is refused even when the row carries every required
      // key plus an arbitrary fifth field: validity is the field contract, never the key count.
      const [producedRoot] = withRoots.roots;
      assert.ok(producedRoot);
      for (const invalid of [
        { ...producedRoot, threshold: 0 },
        { ...producedRoot, directChildCount: -1 },
        { ...producedRoot, reason: "inferred" },
        { ...producedRoot, taskId: "" },
      ]) {
        const padded = { ...invalid, diagnostic: { deferred: 1 } };
        assert.equal(Object.keys(padded).length, Object.keys(producedRoot).length + 1);
        assert.throws(
          () => parseDaemonReadResult("repo.tasks.wip", { ...withRoots, roots: [padded] }),
          /task WIP snapshot/u,
        );
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});

describe("task-lifecycle-rpc.integration.test.ts", () => {
  test(
    "real daemon RPC unblocks, replans, cancels and reinstates through the shared transition action",
    taskLifecycleRpcCases.case_01,
  );
  test(
    "real daemon RPC review-return uses owner rework and retains policy and owner checks",
    taskLifecycleRpcCases.case_02,
  );
  test(
    "owner rework past the rework budget requires a premise review recorded after the last return",
    taskLifecycleRpcCases.case_03,
  );
  describe("task-witness-rpc", () => {
    const scope_1 = taskLifecycleRpcCases.createScope_1();
    test(
      "real host RPC runs only the declared gate, rejects forged results and unauthorized requests, and fences concurrent claims",
      scope_1.case_04,
    );
  });
  describe("task-claimable", () => {
    const scope_2 = taskLifecycleRpcCases.createScope_2();
    test(
      "fresh claimable query applies three scopes, live membership, task permission and lease without writes",
      scope_2.case_05,
    );
    test(
      "live node authorization reads claim candidates under all configured scopes",
      { timeout: 60_000 },
      scope_2.case_06,
    );
    test(
      "task assignment uses the source revision for its first CAS and the relation revision thereafter",
      { timeout: 60_000 },
      scope_2.case_07,
    );
    test(
      "repo.tasks.claimable and readNodeAutoClaimCandidates exclude depends-on and awaits blocked tasks until resolved",
      { timeout: 60_000 },
      scope_2.case_08,
    );
  });
  describe("task-projection-cache-upgrade", () => {
    const scope_3 = taskLifecycleRpcCases.createScope_3();
    test("a schema-38 cache carrying the retired snapshot key serves its rows without a replay", scope_3.case_09);
    test("an existing schema-37 cache with retired codeDoc fields rebuilds before guiTasks reads it", scope_3.case_10);
  });
});
