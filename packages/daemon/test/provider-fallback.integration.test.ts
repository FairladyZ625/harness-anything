// harness-test-tier: integration
import { waitForArrival, waitForDurableValue, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeTaskEventReader } from "@harness-anything/storage";
import { type AgentDefinitionSnapshot, type AgentRuntimeEventV1 } from "@harness-anything/kernel";
import type { RuntimeInstanceSummary, RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { dispatchStreamPath, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { taskDispatchRowsSettled } from "../src/daemon-host/dispatch-read.ts";
import type { TaskDispatchRow } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  setFixtureAgentBinding,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { makeRuntimeSpawner } from "../src/daemon-host/runtime-spawn.ts";
import type { RuntimeBinding, RuntimeProcess } from "../src/daemon-host/runtime-spawn-types.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { adoptRuntimes } from "../src/daemon-host/runtime-spawn-adoption.ts";
import { scheduleFallbackContinuation } from "../src/daemon-host/runtime-spawn-fallback.ts";
import { runtimeSpawnError } from "../src/runtime-engine/runtime-spawn-errors.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import type { RuntimeAttemptTerminal } from "../src/daemon-host/runtime-spawn-types.ts";
import { RuntimeBoundaryError } from "../src/daemon-host/runtime/model-slot-queue.ts";
import { dispatchLifecycleReadOf } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const binding = withPolicyGroup(
  {
    actor: { principal: { personId: "person-provider-fallback" }, executor: null },
    source: "local" as const,
  },
  "admin",
);
const installation: RuntimeInstallationWitness = {
  installationId: "installation-provider-fallback",
  kindId: "codex",
  executablePath: "/opt/witnessed/provider-fallback",
  version: "1.0.0",
  observedAt: "2026-08-26T00:00:00.000Z",
};
type Behavior =
  | "429"
  | "429-reset"
  | "429-rate"
  | "request_unavailable"
  | "success"
  | "worker_stop"
  | "empty_success"
  | "stderr_fail"
  | "task_input"
  | "model_error"
  | "policy_error"
  | "acp_stream_error"
  | "acp_model_error"
  | "acp_protocol_error"
  | "acp_success";
const behaviors = new Map<string, Behavior>([
  ["provider-rate-first", "429"],
  ["provider-success-second", "success"],
  ["provider-unavailable-first", "request_unavailable"],
  ["provider-reset-first", "429-reset"],
  ["provider-reset-second", "success"],
  ["provider-rate-a", "429"],
  ["provider-rate-b", "429"],
  ["provider-rate-c", "success"],
  ["provider-stop-first", "worker_stop"],
  ["provider-unused-second", "success"],
  ["provider-restart-first", "429-reset"],
  // Restart can observe a finished process before its exit code is recorded. Keep the successor
  // free of tool activity so this case measures continuation independently of loss after tools.
  ["provider-restart-second", "worker_stop"],
  ["provider-empty-success", "empty_success"],
  ["provider-bare-first", "429"],
  ["provider-bare-second", "success"],
  ["provider-bare-cross-kind", "success"],
  ["provider-bare-other-model", "success"],
  ["provider-input-first", "task_input"],
  ["provider-model-first", "model_error"],
  ["provider-policy-first", "policy_error"],
  ["provider-stderr-first", "stderr_fail"],
  ["provider-stderr-second", "success"],
  ["provider-retry-once", "success"],
  ["provider-rate-solo", "429-rate"],
  ["provider-acp-error-first", "acp_stream_error"],
  ["provider-acp-success-second", "acp_success"],
  ["provider-acp-model-first", "acp_model_error"],
  ["provider-acp-protocol-first", "acp_protocol_error"],
  ["provider-acp-protocol-unused", "success"],
]);

test("provider fallback switches attempts, exhausts without blocking the task, and never switches on worker_stop", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-provider-fallback-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    instances = [...behaviors.keys()].map((instanceId) => runtimeInstance(instanceId, acpKind(instanceId))),
    prompts = new Map<string, string[]>(),
    models = new Map<string, string | undefined>();
  const eventually = <T>(read: () => T | null | Promise<T | null>, _timeoutMs?: number): Promise<T> =>
    waitForArrival(read, watchDirectoryArrival(parent));
  let launchSequence = 0;
  let availableInstances = instances;
  let retryOnceLaunches = 0;
  const rejectedLaunches = new Set<string>();
  mkdirSync(root);
  git(root, "init", "-q");
  git(root, "config", "user.name", "Provider Fallback Test");
  git(root, "config", "user.email", "provider-fallback@example.invalid");
  git(root, "commit", "--allow-empty", "-qm", "base");
  let pinnedNow: number | undefined;
  let clockOffset = 0;
  const open = () =>
    openRepoCell({
      now: () => new Date(pinnedNow ?? Date.now() + clockOffset).toISOString(),
      repoId: workspaceId("provider-fallback"),
      rootDir: canonicalRoot(root),
      ownerId: "provider-fallback",
      identitySession: async () => binding.identityAuthorization.session,
      runtimeDaemonRoute: {
        userRoot,
        daemonId: "provider-fallback",
        endpoint: path.join(userRoot, "provider-fallback.sock"),
      },
      runtimeInstances: () => availableInstances,
      prepareRuntimeLaunch: async (instanceId, request) => {
        if (rejectedLaunches.has(instanceId))
          throw new Error("fixture continuation launch rejected OPENAI_API_KEY=sk-continuation-secret");
        const kind = acpKind(instanceId);
        return {
          definition: definition(instanceId, request.model ?? `${instanceId}-model`, kind),
          installation: installationFor(kind),
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        };
      },
      runtimeLaunch: (prepared) => {
        const instanceId = prepared.definition.instanceId,
          behavior = behaviors.get(instanceId);
        assert.ok(behavior, `missing fake behavior for ${instanceId}`);
        models.set(instanceId, prepared.definition.model);
        prompts.set(instanceId, [...(prompts.get(instanceId) ?? []), prepared.prompt]);
        // provider-retry-once is the single-candidate retry fixture: its first launch is rate
        // limited and every later launch succeeds, so one retry round recovers the dispatch.
        if (instanceId === "provider-retry-once") {
          retryOnceLaunches += 1;
          return fakeProcess(syntheticStoppedPid(launchSequence++), retryOnceLaunches === 1 ? "429-rate" : "success");
        }
        const resetAt =
          instanceId === "provider-restart-first" ? new Date(pinnedNow! + 60_000).toISOString() : undefined;
        return fakeProcess(syntheticStoppedPid(launchSequence++), behavior, resetAt);
      },
    });
  let cell = await open();
  try {
    // Keep this first chain independent from the repository's global allowlist order. The
    // startup retry assertion is about retrying the declared successor, so expose only those
    // two providers while it runs.
    availableInstances = instances.filter((instance) =>
      ["provider-unavailable-first", "provider-success-second"].includes(instance.instanceId),
    );
    await installAgent(cell, "fallback-request-unavailable", [
      { instance: "provider-unavailable-first" },
      { instance: "provider-success-second" },
    ]);
    const configuredStartupProviders = await cell.run(
      {
        kind: "settings-update",
        runtimeAllowedInstances: ["provider-unavailable-first", "provider-success-second"],
      },
      binding,
    );
    assert.ok(["applied", "no_changes"].includes(String(configuredStartupProviders.outcome)));
    const startupSettings = (await cell.read("repo.settings.read")) as {
      readonly settings?: { readonly runtime?: { readonly allowedInstances?: readonly string[] } };
    };
    for (const instance of ["provider-unavailable-first", "provider-success-second"])
      assert.ok(
        startupSettings.settings?.runtime?.allowedInstances?.includes(instance),
        `${instance} must be included in the startup-retry fixture allowlist`,
      );
    await startTask(cell, root, "task_provider_unavailable", "execution-provider-unavailable");
    await cell.spawnRuntime(
      {
        agentId: "fallback-request-unavailable",
        cwd: { scope: "repo-root" },
        prompt: "Retry the provider startup rejection before any tool call.",
        taskId: "task_provider_unavailable",
        dispatchKey: "provider-fallback-request-unavailable",
      },
      binding,
    );
    const startupDispatch = (await cell.read("repo.task.dispatches", { taskId: "task_provider_unavailable" }))
      .dispatches[0];
    assert.deepEqual(
      readDispatchStream(root, startupDispatch!.dispatchId)?.header.fallbackAttempt?.candidates.map(
        ({ instance }) => instance,
      ),
      ["provider-unavailable-first", "provider-success-second"],
      "the retry test must launch the declared chain without unrelated candidates",
    );
    let unavailableObserved: readonly TaskDispatchRow[] = [];
    const unavailableRetried = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_unavailable" })).dispatches;
      unavailableObserved = rows;
      if (rows.length === 2) assert.equal(rows[0]?.nextDispatchId, rows[1]?.dispatchId, JSON.stringify(rows));
      return rows.length === 2 && rows[1]?.outcome === "stopped" && taskDispatchRowsSettled(rows) ? rows : null;
    }).catch((error: Error) => {
      throw new Error(`${error.message}: ${JSON.stringify(unavailableObserved)}`);
    });
    assertAttemptChain(unavailableRetried, ["provider-unavailable-first", "provider-success-second"]);
    assert.deepEqual(
      unavailableRetried.map(({ classification }) => classification),
      ["provider_fault", "worker_stop"],
    );
    assert.match(unavailableRetried[0]?.reason ?? "", /request_unavailable/u);

    availableInstances = instances;
    await installAgent(cell, "fallback-success", [
      { instance: "provider-rate-first" },
      { instance: "provider-success-second" },
    ]);
    const configuredFallbackProviders = await cell.run(
      {
        kind: "settings-update",
        runtimeAllowedInstances: ["provider-rate-first", "provider-success-second"],
      },
      binding,
    );
    assert.ok(["applied", "no_changes"].includes(String(configuredFallbackProviders.outcome)));
    await startTask(cell, root, "task_provider_fallback_success", "execution-provider-fallback-success");
    await cell.spawnRuntime(
      {
        agentId: "fallback-success",
        cwd: { scope: "repo-root" },
        prompt: "Finish the success fallback mission.",
        taskId: "task_provider_fallback_success",
        dispatchKey: "provider-fallback-success",
      },
      binding,
    );
    const fallbackDispatch = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_success" }))
      .dispatches[0];
    assert.deepEqual(
      readDispatchStream(root, fallbackDispatch!.dispatchId)?.header.fallbackAttempt?.candidates.map(
        ({ instance }) => instance,
      ),
      ["provider-rate-first", "provider-success-second"],
      "the quota fallback fixture must launch its declared provider chain",
    );
    // An opened stream can report status unknown before launch; wait for canonical settlement.
    const completed = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_success" })).dispatches;
      assert.equal(
        rows.some(
          (row) =>
            row.lifecycle?.policy?.groupSettled === true && row.outcome === "failed" && row.nextDispatchId === null,
        ),
        false,
        JSON.stringify(rows),
      );
      // The successor is published only after its predecessor links to it, so no read may see both
      // rows with the predecessor still scheduled.
      if (rows.length === 2) assert.equal(rows[0]?.nextDispatchId, rows[1]?.dispatchId, JSON.stringify(rows));
      return rows.length === 2 && rows[1]?.outcome === "stopped" && taskDispatchRowsSettled(rows) ? rows : null;
    });
    assertAttemptChain(completed, ["provider-rate-first", "provider-success-second"]);
    assert.deepEqual(
      completed.map(({ classification }) => classification),
      ["provider_quota", "worker_stop"],
    );
    assert.match(completed[0]?.reason ?? "", /HTTP 429/u);
    assert.match(completed[1]?.reason ?? "", /without a submitted delivery/u);
    assert.doesNotMatch(JSON.stringify(completed), /sk-provider-fallback-secret/u);
    const fallbackPrompt = prompts.get("provider-success-second")?.at(-1) ?? "";
    assert.match(fallbackPrompt, /# Provider fallback continuation/u);
    const progress = fallbackPrompt.match(/<runtime-progress>[\s\S]*?<\/runtime-progress>/u)?.[0];
    assert.ok(progress, fallbackPrompt);
    assert.ok(Buffer.byteLength(progress, "utf8") <= 2048);
    assert.match(progress, /HEAD: [a-f0-9]+ /u);
    assert.match(progress, /Last attempt: provider_quota/u);
    assert.match(progress, /Reason: [^\n]*429/u);
    assert.doesNotMatch(fallbackPrompt, /sk-provider-fallback-secret/u);
    const runtimeStatus = await cell.read("repo.agentRuntime.sessions.read", {
      runtimeSessionId: completed[0]!.runtimeSessionId,
    });
    assert.deepEqual(
      runtimeStatus.session.attemptChain?.attempts.map(({ attemptIndex, provider, classification }) => ({
        attemptIndex,
        provider: provider.instance,
        classification,
      })),
      [
        { attemptIndex: 0, provider: "provider-rate-first", classification: "provider_quota" },
        { attemptIndex: 1, provider: "provider-success-second", classification: "worker_stop" },
      ],
    );
    const restoredProviders = await cell.run(
      { kind: "settings-update", runtimeAllowedInstances: instances.map(({ instanceId }) => instanceId) },
      binding,
    );
    assert.ok(["applied", "no_changes"].includes(String(restoredProviders.outcome)));

    availableInstances = instances.filter((instance) =>
      ["provider-rate-a", "provider-rate-b"].includes(instance.instanceId),
    );
    await installAgent(cell, "fallback-exhausted", [{ instance: "provider-rate-a" }, { instance: "provider-rate-b" }]);
    await startTask(cell, root, "task_provider_fallback_exhausted", "execution-provider-fallback-exhausted");
    await cell.spawnRuntime(
      {
        agentId: "fallback-exhausted",
        cwd: { scope: "repo-root" },
        prompt: "Exhaust the provider chain.",
        taskId: "task_provider_fallback_exhausted",
        dispatchKey: "provider-fallback-exhausted",
      },
      binding,
    );
    const exhausted = await eventually(async () => {
      const task = (await cell.read("repo.tasks.list")).rows.find(
          (row) => row.taskId === "task_provider_fallback_exhausted",
        ),
        rows = (
          await cell.read("repo.task.dispatches", {
            taskId: "task_provider_fallback_exhausted",
          })
        ).dispatches;
      return task?.snapshot.task?.status === "active" &&
        task.snapshot.lease === null &&
        rows.length === 2 &&
        rows[1]?.lifecycle?.policy?.groupSettled === true
        ? { task, rows }
        : null;
    });
    assert.equal(exhausted.task.snapshot.task?.status, "active", JSON.stringify(exhausted.task.snapshot));
    assert.equal(exhausted.task.snapshot.lease, null);
    assert.equal(exhausted.rows.filter(({ status }) => status === "running").length, 0);
    assert.deepEqual(
      exhausted.rows.map(({ classification }) => classification),
      ["provider_quota", "provider_quota"],
    );
    assert.equal(exhausted.rows[1]?.lifecycle?.groupPhase, "closed");
    const exhaustionEvents = (await readFixtureEvents("provider-fallback", root)).filter(
        (event) => event.taskId === "task_provider_fallback_exhausted",
      ),
      exhaustionReleases = exhaustionEvents.filter((event) => event.type === "lease_released");
    assert.deepEqual(
      exhaustionReleases.map((event) => event.actor.executor),
      [
        null,
        { kind: "agent", id: `runtime-session:${exhausted.rows[0]!.runtimeSessionId}` },
        { kind: "agent", id: `runtime-session:${exhausted.rows[1]!.runtimeSessionId}` },
      ],
      "dispatcher-to-attempt handoffs and terminal settlement must each release their current lease generation",
    );
    assert.equal(exhaustionEvents.filter((event) => event.type === "task_transitioned").length, 0);
    const exhaustion = exhaustionReleases.at(-1);
    assert.deepEqual(exhaustion?.payload.mutation.fields, ["lease"]);
    assert.equal(exhaustion?.payload.task.status, "active");
    const restartedTask = await cell.run(
      {
        kind: "task-start",
        taskId: "task_provider_fallback_exhausted",
        executionId: "execution-provider-fallback-exhausted",
      },
      binding,
    );
    assert.equal(restartedTask.outcome, "applied", JSON.stringify(restartedTask));

    availableInstances = instances;
    await installAgent(cell, "fallback-explicit-priority", [
      { instance: "provider-rate-a" },
      { instance: "provider-rate-b" },
      { instance: "provider-rate-c" },
    ]);
    await startTask(
      cell,
      root,
      "task_provider_fallback_explicit_priority",
      "execution-provider-fallback-explicit-priority",
    );
    await cell.spawnRuntime(
      {
        agentId: "fallback-explicit-priority",
        runtimeInstanceId: "provider-rate-b",
        cwd: { scope: "repo-root" },
        prompt: "Continue only after the requested provider.",
        taskId: "task_provider_fallback_explicit_priority",
        dispatchKey: "provider-fallback-explicit-priority",
      },
      binding,
    );
    const explicitPriority = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_explicit_priority" }))
        .dispatches;
      return rows.length >= 2 ? rows : null;
    });
    assert.deepEqual(
      explicitPriority.slice(0, 2).map(({ provider }) => provider.instance),
      ["provider-rate-b", "provider-rate-c"],
      "an explicit provider must continue only through later configured providers",
    );

    await startTask(cell, root, "task_provider_three_attempts", "execution-three-attempts");
    await cell.spawnRuntime(
      {
        agentId: "fallback-explicit-priority",
        cwd: { scope: "repo-root" },
        prompt: "Continue across two failed providers.",
        taskId: "task_provider_three_attempts",
        dispatchKey: "three-attempts",
      },
      binding,
    );
    const threeAttempts = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_three_attempts" })).dispatches;
      return rows.length === 3 && rows[2]?.outcome === "stopped" ? rows : null;
    });
    assertAttemptChain(threeAttempts, ["provider-rate-a", "provider-rate-b", "provider-rate-c"]);

    availableInstances = instances.filter((instance) =>
      ["provider-rate-a", "provider-rate-c"].includes(instance.instanceId),
    );
    await installAgent(cell, "fallback-launch-rejected", [
      { instance: "provider-rate-a" },
      { instance: "provider-rate-c" },
    ]);
    await startTask(cell, root, "task_provider_launch_rejected", "execution-launch-rejected");
    rejectedLaunches.add("provider-rate-c");
    await cell.spawnRuntime(
      {
        agentId: "fallback-launch-rejected",
        cwd: { scope: "repo-root" },
        prompt: "Report a rejected continuation.",
        taskId: "task_provider_launch_rejected",
        dispatchKey: "launch-rejected",
      },
      binding,
    );
    const rejected = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_launch_rejected" })).dispatches;
      return rows.length === 1 && rows[0]?.lifecycle?.policy?.groupSettled === true ? rows[0] : null;
    });
    assert.match(rejected.reason ?? "", /fixture continuation launch rejected/u);
    assert.doesNotMatch(JSON.stringify(rejected), /sk-continuation-secret/u);
    assert.equal(rejected.outcome, "failed");
    rejectedLaunches.clear();
    availableInstances = instances;

    await installAgent(cell, "fallback-worker-stop", [
      { instance: "provider-stop-first" },
      { instance: "provider-unused-second" },
    ]);
    await startTask(cell, root, "task_provider_worker_stop", "execution-provider-worker-stop");
    await cell.spawnRuntime(
      {
        agentId: "fallback-worker-stop",
        cwd: { scope: "repo-root" },
        prompt: "Stop normally without switching provider.",
        taskId: "task_provider_worker_stop",
        dispatchKey: "provider-worker-stop",
      },
      binding,
    );
    const stopped = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_worker_stop" })).dispatches;
      return rows.length === 1 && rows[0]?.outcome === "stopped" && taskDispatchRowsSettled(rows) ? rows : null;
    });
    assert.equal(stopped[0]?.classification, "worker_stop");
    assert.equal(stopped[0]?.fallbackState, null);
    assert.equal(stopped[0]?.nextDispatchId, null);
    assert.equal(prompts.has("provider-unused-second"), false);

    await installAgent(cell, "fallback-empty-success", [{ instance: "provider-empty-success" }]);
    await startTask(cell, root, "task_provider_empty_success", "execution-provider-empty-success");
    await cell.spawnRuntime(
      {
        agentId: "fallback-empty-success",
        cwd: { scope: "repo-root" },
        prompt: "Exit zero without structured provider output.",
        taskId: "task_provider_empty_success",
        dispatchKey: "provider-empty-success",
      },
      binding,
    );
    const emptySuccess = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_empty_success" })).dispatches;
      // A repo-root worker with no delivery settles unknown; its zero exit and result reference
      // no longer restate success (F-4C182EEE).
      return rows.length === 1 && rows[0]?.outcome === "unknown" ? rows[0] : null;
    });
    assert.equal(emptySuccess.outcome, "unknown");
    assert.equal(emptySuccess.exitCode, 0);
    assert.match(emptySuccess.reason ?? "", /outcome is unknown/u);

    await installAgent(cell, "fallback-restart", [
      { instance: "provider-restart-first" },
      { instance: "provider-restart-second" },
    ]);
    await startTask(cell, root, "task_provider_fallback_restart", "execution-provider-fallback-restart");
    // Zero backoff lets the old writer launch the successor while close() is draining.
    // Hold its clock before quota reset until ownership has passed to the reopened cell.
    pinnedNow = Date.now();
    await cell.spawnRuntime(
      {
        agentId: "fallback-restart",
        cwd: { scope: "repo-root" },
        prompt: "Resume fallback after daemon restart.",
        taskId: "task_provider_fallback_restart",
        dispatchKey: "provider-fallback-restart",
      },
      binding,
    );
    const pendingRestart = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_restart" })).dispatches;
      assert.ok(rows.length <= 1, "successor started before restart");
      return rows[0]?.lifecycle?.groupPhase === "waiting_backoff" && rows[0].resetAt ? rows : null;
    });
    assert.equal(pendingRestart[0]?.resetAt, new Date(pinnedNow + 60_000).toISOString());
    await cell.close();
    assert.equal(prompts.has("provider-restart-second"), false);
    clockOffset = 60_000;
    pinnedNow = undefined;
    cell = await open();
    const restarted = await waitForDurableValue(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_restart" })).dispatches;
      // The successor is published only after its predecessor links to it, so no read may see both
      // rows with the predecessor still scheduled.
      if (rows.length === 2) assert.equal(rows[0]?.nextDispatchId, rows[1]?.dispatchId, JSON.stringify(rows));
      return rows.length > 0 && taskDispatchRowsSettled(rows) ? rows : null;
    });
    assert.equal(restarted.length, 2, restarted.map(({ reason }) => reason).join("\n"));
    assertAttemptChain(restarted, ["provider-restart-first", "provider-restart-second"]);
    assert.equal(prompts.get("provider-restart-second")?.length, 1);
    const successor = restarted[1]!;
    assert.ok(successor.exitCode === null || successor.exitCode === 0, JSON.stringify(successor));
    assert.equal(successor.outcome, successor.exitCode === null ? "unknown" : "stopped", JSON.stringify(successor));

    await startTask(cell, root, "task_provider_fallback_bare", "execution-provider-fallback-bare");
    await cell.spawnRuntime(
      {
        runtimeInstanceId: "provider-bare-first",
        cwd: { scope: "repo-root" },
        prompt: "Fall back without an Agent declaration.",
        taskId: "task_provider_fallback_bare",
        dispatchKey: "provider-fallback-bare",
      },
      binding,
    );
    const bare = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_bare" })).dispatches;
      // The successor is published only after its predecessor links to it, so no read may see both
      // rows with the predecessor still scheduled.
      if (rows.length === 2) assert.equal(rows[0]?.nextDispatchId, rows[1]?.dispatchId, JSON.stringify(rows));
      return rows.length === 2 && rows[1]?.outcome === "stopped" && taskDispatchRowsSettled(rows) ? rows : null;
    });
    assertAttemptChain(bare, ["provider-bare-first", "provider-bare-second"]);
    assert.equal(models.get("provider-bare-first"), "bare-model");
    assert.equal(models.get("provider-bare-second"), "bare-model");
    assert.equal(models.has("provider-bare-cross-kind"), false);
    assert.equal(models.has("provider-bare-other-model"), false);

    // decision/dec_FCD38D503B0C0752B83A417246/CH2: task/configuration errors never retry.
    for (const [suffix, first] of [
      ["input", "provider-input-first"],
      ["model", "provider-model-first"],
      ["policy", "provider-policy-first"],
    ]) {
      const taskId = `task_provider_no_fallback_${suffix}`;
      await installAgent(cell, `no-fallback-${suffix}`, [{ instance: first! }, { instance: "provider-unused-second" }]);
      await startTask(cell, root, taskId, `execution-provider-no-fallback-${suffix}`);
      await cell.spawnRuntime(
        {
          agentId: `no-fallback-${suffix}`,
          cwd: { scope: "repo-root" },
          prompt: "Surface this task failure without changing provider.",
          taskId,
          dispatchKey: `no-fallback-${suffix}`,
        },
        binding,
      );
      const rows = await eventually(async () => {
        const rows = (await cell.read("repo.task.dispatches", { taskId })).dispatches;
        return taskDispatchRowsSettled(rows) && rows.length > 0 ? rows : null;
      });
      assert.equal(rows.length, 1, JSON.stringify(rows));
      assert.equal(rows[0]?.classification, "gate_red");
      assert.equal(rows[0]?.fallbackState, null);
      assert.equal(rows[0]?.nextDispatchId, null);
      assert.equal(prompts.has("provider-unused-second"), false);
      assert.match(
        rows[0]?.reason ?? "",
        suffix === "input" ? /Task input file missing/u : suffix === "model" ? /model_not_found/u : /content policy/u,
      );
    }

    await installAgent(cell, "fallback-stderr-bounded", [
      { instance: "provider-stderr-first" },
      { instance: "provider-stderr-second" },
    ]);
    await startTask(cell, root, "task_provider_fallback_stderr", "execution-provider-fallback-stderr");
    await cell.spawnRuntime(
      {
        agentId: "fallback-stderr-bounded",
        cwd: { scope: "repo-root" },
        prompt: "Fail with a large provider stderr log.",
        taskId: "task_provider_fallback_stderr",
        dispatchKey: "provider-fallback-stderr",
      },
      binding,
    );
    const stderrBounded = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_stderr" })).dispatches;
      // The successor is published only after its predecessor links to it, so no read may see both
      // rows with the predecessor still scheduled.
      if (rows.length === 2) assert.equal(rows[0]?.nextDispatchId, rows[1]?.dispatchId, JSON.stringify(rows));
      return rows.length === 2 && rows[1]?.outcome === "stopped" && taskDispatchRowsSettled(rows) ? rows : null;
    });
    assertAttemptChain(stderrBounded, ["provider-stderr-first", "provider-stderr-second"]);
    assert.equal(stderrBounded[0]?.classification, "provider_fault");
    const stderrReason = stderrBounded[0]?.reason ?? "";
    assert.equal(stderrReason.includes("\n"), false, JSON.stringify(stderrReason));
    assert.match(stderrReason, /^HTTP 503: PROVIDER-STDERR-FIRST-LINE startup log/u);
    assert.match(stderrReason, /full diagnostics: file:\.harness\/runtime\/dispatches\//u);
    assert.doesNotMatch(stderrReason, /PROVIDER-STDERR-RAW-LINE-3/u);
    const stderrContinuation = prompts.get("provider-stderr-second")?.[0] ?? "";
    assert.match(stderrContinuation, /# Provider fallback continuation/u);
    assert.match(stderrContinuation, /Last attempt: provider_fault/u);
    assert.match(stderrContinuation, /full diagnostics: file:\.harness\/runtime\/dispatches\//u);
    assert.doesNotMatch(stderrContinuation, /PROVIDER-STDERR-RAW-LINE-3/u);
    assert.ok(
      existsSync(dispatchStreamPath(root, stderrBounded[0]!.dispatchId)),
      "the reason's diagnostics reference must point at a real dispatch stream",
    );
    // A quota receipt without resetAt permanently froze provider-rate-first in the success block
    // above, and the cell's health store is shared for the whole test, so this block needs its own
    // unfrozen pair to observe a scheduled reset-window continuation.
    await installAgent(cell, "fallback-reset-window", [
      { instance: "provider-reset-first" },
      { instance: "provider-reset-second" },
    ]);
    await startTask(cell, root, "task_provider_reset_window", "execution-provider-reset-window");
    await cell.spawnRuntime(
      {
        agentId: "fallback-reset-window",
        cwd: { scope: "repo-root" },
        prompt: "Wait for provider quota reset.",
        taskId: "task_provider_reset_window",
        dispatchKey: "provider-reset-window",
      },
      binding,
    );
    // The scheduled fallback state lands on the dispatch stream before the terminal
    // runtime_session_outcome_observed event commits through the write queue, and the row's
    // resetAt becomes visible only with that event — wait for the publication, not just the
    // stream state.
    let resetObserved: readonly TaskDispatchRow[] = [];
    const resetScheduled = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_reset_window" })).dispatches;
      resetObserved = rows;
      return rows.length === 1 &&
        rows[0]?.lifecycle?.groupPhase === "waiting_backoff" &&
        rows[0]?.resetAt === "2099-01-01T00:00:00.000Z"
        ? { row: rows[0] }
        : null;
    }).catch((error: Error) => {
      throw new Error(`${error.message}: ${JSON.stringify(resetObserved)}`);
    });
    assert.equal(resetScheduled.row.outcome, "failed");
    assert.equal(resetScheduled.row.classification, "provider_quota");
    assert.equal(resetScheduled.row.resetAt, "2099-01-01T00:00:00.000Z");
    const future = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [resetScheduled.row.dispatchId] });
    assert.ok(future.status === "ready");
    assert.equal(future.rows[0]?.policy.groupSettled, false, "future fallback keeps its group open");
    assert.equal(future.rows[0]?.successor.schedule?.notBeforeAt, "2099-01-01T00:00:00.000Z");
    assert.equal(future.rows[0]?.controlLeafDispatchId, resetScheduled.row.dispatchId);

    // owner ruling 2026-10-21 14:35 (T4): a single servable runtime row still gets the bounded
    // retry chain — the first provider failure may not be the dispatch's last word.
    availableInstances = instances.filter((instance) => instance.instanceId === "provider-retry-once");
    await installAgent(cell, "fallback-single-retry", [{ instance: "provider-retry-once" }]);
    assert.ok(
      ["applied", "no_changes"].includes(
        String(
          (
            await cell.run(
              {
                kind: "settings-update",
                runtimeProviderMaxRetries: 2,
                runtimeProviderCooldownBaseSeconds: 0,
              },
              binding,
            )
          ).outcome,
        ),
      ),
    );
    await startTask(cell, root, "task_provider_fallback_single_retry", "execution-provider-fallback-single-retry");
    await cell.spawnRuntime(
      {
        agentId: "fallback-single-retry",
        cwd: { scope: "repo-root" },
        prompt: "Retry the only declared provider after a transient rate limit.",
        taskId: "task_provider_fallback_single_retry",
        dispatchKey: "provider-fallback-single-retry",
      },
      binding,
    );
    let singleObserved: readonly TaskDispatchRow[] = [];
    const singleRetried = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_single_retry" }))
        .dispatches;
      singleObserved = rows;
      if (rows.length === 2) assert.equal(rows[0]?.nextDispatchId, rows[1]?.dispatchId, JSON.stringify(rows));
      return rows.length === 2 && rows[1]?.outcome === "stopped" && taskDispatchRowsSettled(rows) ? rows : null;
    }).catch((error: Error) => {
      throw new Error(`${error.message}: ${JSON.stringify(singleObserved)}`);
    });
    assert.equal(singleRetried.length, 2, JSON.stringify(singleRetried));
    assertAttemptChain(singleRetried, ["provider-retry-once", "provider-retry-once"]);
    assert.deepEqual(
      singleRetried.map(({ classification }) => classification),
      ["provider_quota", "worker_stop"],
    );
    assert.match(prompts.get("provider-retry-once")?.[1] ?? "", /# Provider fallback continuation/u);

    availableInstances = instances.filter((instance) => instance.instanceId === "provider-rate-solo");
    await installAgent(cell, "fallback-solo-exhausted", [{ instance: "provider-rate-solo" }]);
    assert.ok(
      ["applied", "no_changes"].includes(
        String(
          (
            await cell.run(
              {
                kind: "settings-update",
                runtimeProviderMaxRetries: 1,
                runtimeProviderCooldownBaseSeconds: 0,
              },
              binding,
            )
          ).outcome,
        ),
      ),
    );
    await startTask(cell, root, "task_provider_fallback_solo_exhausted", "execution-provider-fallback-solo-exhausted");
    await cell.spawnRuntime(
      {
        agentId: "fallback-solo-exhausted",
        cwd: { scope: "repo-root" },
        prompt: "Exhaust the single-provider retry budget.",
        taskId: "task_provider_fallback_solo_exhausted",
        dispatchKey: "provider-fallback-solo-exhausted",
      },
      binding,
    );
    let soloObserved: readonly TaskDispatchRow[] = [];
    const soloExhausted = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_solo_exhausted" }))
        .dispatches;
      soloObserved = rows;
      return rows.length === 2 && rows[1]?.lifecycle?.policy?.groupSettled === true && taskDispatchRowsSettled(rows)
        ? rows
        : null;
    }).catch((error: Error) => {
      throw new Error(`${error.message}: ${JSON.stringify(soloObserved)}`);
    });
    assert.equal(soloExhausted.length, 2, JSON.stringify(soloExhausted));
    assert.equal(soloExhausted[1]?.lifecycle?.groupPhase, "closed");
    assert.deepEqual(
      soloExhausted.map(({ classification }) => classification),
      ["provider_quota", "provider_quota"],
    );
    assert.deepEqual(
      soloExhausted.map(({ provider }) => provider.instance),
      ["provider-rate-solo", "provider-rate-solo"],
    );
    assert.equal(new Set(soloExhausted.map(({ attemptGroupId }) => attemptGroupId)).size, 1);
    assert.match(soloExhausted[1]?.reason ?? "", /exhausted after 2 attempt\(s\) and 1 retry round/u);

    // A bare ACP Internal error belongs to the provider, not the task: the attempt
    // retries on the next declared row instead of settling gate_red.
    availableInstances = instances.filter((instance) =>
      ["provider-acp-error-first", "provider-acp-success-second"].includes(instance.instanceId),
    );
    await installAgent(
      cell,
      "fallback-acp-stream",
      [{ instance: "provider-acp-error-first" }, { instance: "provider-acp-success-second" }],
      "devin",
    );
    await startTask(cell, root, "task_provider_fallback_acp_stream", "execution-provider-fallback-acp-stream");
    await cell.spawnRuntime(
      {
        agentId: "fallback-acp-stream",
        cwd: { scope: "repo-root" },
        prompt: "Continue past a provider stream error.",
        taskId: "task_provider_fallback_acp_stream",
        dispatchKey: "provider-fallback-acp-stream",
      },
      binding,
    );
    let acpObserved: readonly TaskDispatchRow[] = [];
    const acpStream = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_fallback_acp_stream" }))
        .dispatches;
      acpObserved = rows;
      if (rows.length === 2) assert.equal(rows[0]?.nextDispatchId, rows[1]?.dispatchId, JSON.stringify(rows));
      return rows.length === 2 && rows[1]?.outcome === "stopped" && taskDispatchRowsSettled(rows) ? rows : null;
    }).catch((error: Error) => {
      throw new Error(`${error.message}: ${JSON.stringify(acpObserved)}`);
    });
    assert.equal(acpStream.length, 2, JSON.stringify(acpStream));
    assert.equal(acpStream[0]?.classification, "provider_fault");
    assert.match(acpStream[0]?.reason ?? "", /Internal error/u);
    assertAttemptChain(acpStream, ["provider-acp-error-first", "provider-acp-success-second"]);
    assert.match(prompts.get("provider-acp-success-second")?.[0] ?? "", /# Provider fallback continuation/u);

    // decision/dec_FCD38D503B0C0752B83A417246/CH2 on the ACP surface: a model the session does
    // not offer is a configuration error and never retries.
    availableInstances = instances.filter((instance) => instance.instanceId === "provider-acp-model-first");
    await installAgent(cell, "no-fallback-acp-model", [{ instance: "provider-acp-model-first" }], "devin");
    await startTask(cell, root, "task_provider_no_fallback_acp_model", "execution-provider-no-fallback-acp-model");
    await cell.spawnRuntime(
      {
        agentId: "no-fallback-acp-model",
        cwd: { scope: "repo-root" },
        prompt: "Surface the ACP model mismatch without changing provider.",
        taskId: "task_provider_no_fallback_acp_model",
        dispatchKey: "no-fallback-acp-model",
      },
      binding,
    );
    const acpModel = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_no_fallback_acp_model" }))
        .dispatches;
      return taskDispatchRowsSettled(rows) && rows.length > 0 ? rows : null;
    });
    assert.equal(acpModel.length, 1, JSON.stringify(acpModel));
    assert.equal(acpModel[0]?.classification, "gate_red");
    assert.equal(acpModel[0]?.fallbackState, null);
    assert.match(acpModel[0]?.reason ?? "", /does not offer model/u);

    // review dispatch_c43db5456d6fb16f9e7970c1 B1: a deterministic request/protocol rejection is
    // the task's failure — it settles gate_red on one row without burning the ladder, and records
    // no provider-health failure that would cool down or freeze a healthy instance.
    availableInstances = instances.filter((instance) =>
      ["provider-acp-protocol-first", "provider-acp-protocol-unused"].includes(instance.instanceId),
    );
    await installAgent(
      cell,
      "no-fallback-acp-protocol",
      [{ instance: "provider-acp-protocol-first" }, { instance: "provider-acp-protocol-unused" }],
      "devin",
    );
    await startTask(
      cell,
      root,
      "task_provider_no_fallback_acp_protocol",
      "execution-provider-no-fallback-acp-protocol",
    );
    await cell.spawnRuntime(
      {
        agentId: "no-fallback-acp-protocol",
        cwd: { scope: "repo-root" },
        prompt: "Surface the protocol rejection without changing provider.",
        taskId: "task_provider_no_fallback_acp_protocol",
        dispatchKey: "no-fallback-acp-protocol",
      },
      binding,
    );
    const acpProtocol = await eventually(async () => {
      const rows = (await cell.read("repo.task.dispatches", { taskId: "task_provider_no_fallback_acp_protocol" }))
        .dispatches;
      return taskDispatchRowsSettled(rows) && rows.length > 0 ? rows : null;
    });
    assert.equal(acpProtocol.length, 1, JSON.stringify(acpProtocol));
    assert.equal(acpProtocol[0]?.classification, "gate_red");
    assert.equal(acpProtocol[0]?.fallbackState, null);
    assert.equal(acpProtocol[0]?.nextDispatchId, null);
    assert.match(acpProtocol[0]?.reason ?? "", /Invalid params/u);
    assert.equal(prompts.has("provider-acp-protocol-unused"), false);
    const healthPath = path.join(userRoot, "runtime-provider-health.json"),
      health = existsSync(healthPath) ? (JSON.parse(readFileSync(healthPath, "utf8")) as Record<string, unknown>) : {};
    assert.equal(health["provider-acp-protocol-first"], undefined, JSON.stringify(health));
  } finally {
    await cell.close();
    removeTempRepository(parent);
  }
});

for (const coordinated of [false, true])
  test(`repeated adoption preserves publication owner in one fallback (coordinated=${coordinated})`, () =>
    verifyFallbackAdoption(coordinated));

test("remote fallback launches one successor despite a rejected optional lifecycle probe", () =>
  verifyFallbackAdoption(false, true));

async function verifyFallbackAdoption(coordinated: boolean, rejectLifecycleProbe = false): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "ha-provider-fallback-adopt-twice-")),
    now = () => new Date().toISOString(),
    receipts = new Map<string, Record<string, unknown>>(),
    published: AgentRuntimeEventV1[] = [];
  const eventually = <T>(read: () => T | null | Promise<T | null>, _timeoutMs?: number): Promise<T> =>
    waitForArrival(read, watchDirectoryArrival(root));
  let adoptLaunchSequence = 1000,
    revision = 0,
    nextLaunches = 0,
    taskContextReads = 0,
    lifecycleProbeReads = 0,
    afterRestart = false,
    scheduled = Promise.resolve();
  const remote = {
      existing: async (opId: string) => receipts.get(opId) ?? null,
      taskContext: async () => {
        assert.ok(rejectLifecycleProbe, "task context is not used by the taskless controls");
        taskContextReads += 1;
        return {
          executionId: "execution-edge-probe",
          packageRoot: root,
          mission: () => "Continue the edge task.",
          planBody: null,
          riskTier: "low" as const,
          riskTierFlowVersion: null,
          profileId: null,
          taskClass: "standard",
          causalContext: null,
          ownerReturnBody: null,
          continuationContext: null,
          reviewerNote: null,
          worktree: null,
        };
      },
      readTaskLifecycleNode: async () => {
        lifecycleProbeReads += 1;
        if (rejectLifecycleProbe && lifecycleProbeReads > 1)
          throw runtimeSpawnError("replica_unavailable", "Optional replica probe unavailable.");
        return "implementation";
      },
      executionCredential: () => ({ credential: "test-only-edge-credential", expiresAt: "2099-01-01T00:00:00Z" }),
      async readRuntimeSession(id: string) {
        return (
          (await this.readRuntimeSessions()).find(
            (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
          ) ?? null
        );
      },
      readDispatchLifecycle: async (query: Parameters<ReturnType<typeof dispatchLifecycleReadOf>>[0]) =>
        dispatchLifecycleReadOf(() => published)(query),
      readRuntimeSessions: async () =>
        published.flatMap((event) => {
          if (event.type !== "runtime_dispatch_requested") return [];
          const outcome = published.findLast(
            (value) =>
              value.type === "runtime_session_outcome_observed" &&
              value.payload.runtimeSessionId === event.payload.runtimeSessionId,
          );
          return [
            {
              runtimeSessionId: event.payload.runtimeSessionId,
              instanceId: event.payload.instanceId,
              providerSessionId: null,
              liveness: outcome ? ("exited" as const) : ("live" as const),
              outcome: outcome?.type === "runtime_session_outcome_observed" ? outcome.payload.outcome : null,
            },
          ];
        }),
      readRuntimeDispatch: async (id: string) =>
        (published.find(
          (event) => event.type === "runtime_dispatch_requested" && event.payload.runtimeSessionId === id,
        ) as Extract<AgentRuntimeEventV1, { type: "runtime_dispatch_requested" }> | undefined) ?? null,
      publish: async (draft: {
        readonly type: AgentRuntimeEventV1["type"];
        readonly payload: Readonly<Record<string, unknown>>;
        readonly opId: string;
        readonly resultBody?: string;
      }) => {
        const event = {
            schema: "agent-runtime-event/v1",
            eventId: `event-${String(++revision)}`,
            workspaceRevision: revision,
            opId: draft.opId,
            type: draft.type,
            actor: binding.actor,
            source: binding.source,
            occurredAt: now(),
            payload: draft.payload,
          } as unknown as AgentRuntimeEventV1,
          receipt = { outcome: "applied", opId: draft.opId };
        published.push(event);
        receipts.set(draft.opId, receipt);
        return { event, receipt };
      },
      archive: async () => ({ outcome: "applied" }),
    },
    agent = {
      id: "fallback-adopt-twice",
      name: "Fallback Adopt Twice",
      instructions: "Exercise durable fallback adoption.",
      runtimes: [{ type: "codex", model: "provider-success-model" }],
    },
    instances = [runtimeInstance("provider-adopt-first"), runtimeInstance("provider-adopt-next")].map((instance) => ({
      ...instance,
      permissionMode: "workspace-write" as const,
    })),
    schedule = (work: () => void | Promise<void>, scheduledBinding?: RuntimeBinding) => {
      scheduled = scheduled.then(async () => {
        if (afterRestart && scheduledBinding) {
          assert.equal(
            Object.hasOwn(scheduledBinding, "writerEpoch"),
            false,
            "fallback queue must use its current owner",
          );
          assert.equal(Object.hasOwn(scheduledBinding, "writerEpochFence"), false);
        }
        await work();
      });
    },
    open = () =>
      makeRuntimeSpawner({
        repoId: "provider-fallback-adopt-twice",
        rootDir: root,
        daemonGeneration: 1,
        ...(rejectLifecycleProbe
          ? { runtimeDaemonRoute: { userRoot: root, daemonId: "edge-probe", endpoint: path.join(root, "daemon.sock") } }
          : {}),
        remote,
        stream: { publish: () => ({}) as never },
        now,
        readSettings: () =>
          ({
            runtime: {
              allowedInstances: instances.map((row) => row.instanceId),
              providerRoundBackoffBaseSeconds: 1,
              providerRoundBackoffMaxSeconds: 1,
              providerMaxRetries: 0,
            },
          }) as never,
        runtimeInstances: () => instances,
        prepareLaunch: async (instanceId, request) => ({
          definition: definition(instanceId, request.model ?? `${instanceId}-model`),
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        resolveAgent: () => agent,
        resolveSquadDispatch: () => ({
          squadId: "same-squad",
          leader: { ...agent, id: "leader" },
          worker: agent,
        }),
        launch: (prepared) => {
          const isNext = prepared.definition.instanceId === "provider-adopt-next";
          if (isNext) nextLaunches += 1;
          return fakeProcess(syntheticStoppedPid(adoptLaunchSequence++), isNext ? "success" : "429");
        },
        schedule,
      });
  let spawner = open();
  try {
    const spawned = await spawner[coordinated ? "spawnCoordinated" : "spawn"](
      {
        agentId: "leader",
        targetAgentId: agent.id,
        cwd: { scope: "repo-root" },
        prompt: "Schedule one durable fallback.",
        taskId: rejectLifecycleProbe ? "task-edge-probe" : null,
        dispatchKey: "adopt-twice",
      },
      binding,
    );
    const first = await eventually(async () => {
      const lifecycle = await remote.readDispatchLifecycle({ by: "dispatch", dispatchIds: [spawned.dispatchId] });
      return lifecycle.status === "ready" && lifecycle.rows[0]?.groupPhase === "waiting_backoff"
        ? readDispatchStream(root, spawned.dispatchId)
        : null;
    });
    const canonical = await eventually(
      async () =>
        published.find(
          (event) =>
            event.type === "runtime_session_outcome_observed" &&
            event.payload.runtimeSessionId === first.header.runtimeSessionId,
        ) ?? null,
    );
    assert.equal(canonical.type, "runtime_session_outcome_observed");
    if (canonical.type === "runtime_session_outcome_observed") {
      assert.equal(canonical.payload.outcome, "failed");
      assert.equal(canonical.payload.attempt?.fallbackState, "scheduled");
    }
    spawner.close();
    const journalPath = dispatchStreamPath(root, first.header.dispatchId),
      lines = readFileSync(journalPath, "utf8").split("\n"),
      header = JSON.parse(lines[0]!);
    header.binding = {
      ...header.binding,
      writerEpoch: 35,
      writerEpochFence: {
        schema: "harness-writer-epoch-fence/v1",
        stateRoot: path.join(root, "old-epochs"),
        repoId: "provider-fallback-adopt-twice",
        holderId: "old-owner",
        epoch: 35,
      },
    };
    lines[0] = JSON.stringify(header);
    writeFileSync(journalPath, lines.join("\n"));
    afterRestart = true;
    spawner = open();
    await spawner.adopt();
    if (!rejectLifecycleProbe) await spawner.adopt();
    const streams = await eventually(async () => {
      const continuationIds = published.flatMap((event) =>
          event.type === "runtime_dispatch_requested" && event.payload.instanceId === "provider-adopt-next"
            ? [event.payload.dispatchId]
            : [],
        ),
        values = [first.header.dispatchId, ...continuationIds]
          .map((dispatchId) => readDispatchStream(root, dispatchId))
          .filter((value): value is NonNullable<typeof value> => value !== null),
        lifecycle = await remote.readDispatchLifecycle({ by: "dispatch", dispatchIds: [first.header.dispatchId] });
      return (values.length === 2 &&
        lifecycle.status === "ready" &&
        lifecycle.rows[0]?.controlLeafDispatchId === continuationIds[0]) ||
        (rejectLifecycleProbe && lifecycle.status === "ready" && lifecycle.rows[0]?.policy.groupSettled)
        ? values
        : null;
    });
    await scheduled;
    const original = streams.find((stream) => stream.header.dispatchId === first.header.dispatchId),
      continuation = streams.find((stream) => stream.header.dispatchId !== first.header.dispatchId),
      continuations = published.filter(
        (event) => event.type === "runtime_dispatch_requested" && event.payload.instanceId === "provider-adopt-next",
      );
    assert.equal(original?.header.squadId, "same-squad");
    assert.equal(continuation?.header.squadId, "same-squad");
    assert.equal(original?.header.publicationOwner, coordinated ? "commander" : "runtime");
    assert.equal(continuation?.header.publicationOwner, original?.header.publicationOwner);
    assert.equal(nextLaunches, 1);
    if (rejectLifecycleProbe) {
      assert.equal(taskContextReads, 3, "both launches and the original settlement obtain required task context");
      assert.equal(lifecycleProbeReads, 2, "the supplied fallback snapshot suppresses a third optional read");
      assert.equal(continuation?.header.taskId, "task-edge-probe");
      assert.equal(continuation?.header.executionId, "execution-edge-probe");
      assert.match(continuation?.header.prompt ?? "", /Workspace probe: progress snapshot unavailable/u);
      assert.match(continuation?.header.prompt ?? "", /Task lifecycle node: unavailable/u);
    }
    assert.equal(continuations.length, 1);
    const lifecycle = await remote.readDispatchLifecycle({ by: "dispatch", dispatchIds: [first.header.dispatchId] });
    assert.ok(lifecycle.status === "ready");
    assert.equal(lifecycle.rows[0]?.controlLeafDispatchId, continuation?.header.dispatchId);
  } finally {
    spawner.close();
    removeTempRepository(root);
  }
}

for (const recovery of ["reconcile", "adoption", "timer"] as const) {
  test(`interrupted fallback exhaustion replays before ${recovery} can launch again`, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "fallback-exhaustion-replay-")),
      repoId = workspaceId(`fallback-exhaustion-${recovery}`),
      taskId = `task_fallback_exhaustion_${recovery}`,
      instance = runtimeInstance("provider-reset-first");
    git(root, "init", "-q");
    git(root, "config", "user.name", "Fallback Replay Test");
    git(root, "config", "user.email", "fallback-replay@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "base");
    const cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "fallback-replay",
      runtimeDaemonRoute: {
        userRoot: path.join(root, ".daemon-user"),
        daemonId: "fallback-replay",
        endpoint: path.join(root, ".daemon-user", "daemon.sock"),
      },
      identitySession: async () => binding.identityAuthorization.session,
      runtimeInstances: () => [instance, runtimeInstance("provider-reset-second")],
      prepareRuntimeLaunch: async (id, request) => ({
        definition: definition(id, request.model ?? `${id}-model`),
        installation,
        executablePath: installation.executablePath,
        args: [],
        env: {},
        cwd: request.cwd,
        prompt: request.prompt,
      }),
      runtimeLaunch: () => fakeProcess(2_147_483_647, "429-reset"),
    });
    try {
      await installAgent(cell, "exhaustion-replay", [
        { instance: instance.instanceId },
        { instance: "provider-reset-second" },
      ]);
      await startTask(cell, root, taskId, `execution-${recovery}`);
      const spawned = await cell.spawnRuntime(
        {
          agentId: "exhaustion-replay",
          taskId,
          cwd: { scope: "repo-root" },
          prompt: "Retain the frozen result across an interrupted exhaustion.",
          dispatchKey: "exhaustion-replay",
        },
        binding,
      );
      const dispatchId = String(spawned.dispatchId),
        pending = await waitForArrival(async () => {
          const read = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
          return read.status === "ready" && read.rows[0]?.policy.fallbackPending ? read.rows[0] : null;
        }, watchDirectoryArrival(root));
      assert.equal(pending.attempt.phase, "closed");
      const stream = readDispatchStream(root, dispatchId)!;
      assert.ok(stream.terminalOutcome);
      const before = (await cell.read("repo.tasks.list")).rows.find((row) => row.taskId === taskId)!;
      assert.ok(before.snapshot.lease, "scheduled fallback retains the task lease");
      const queue: (() => void | Promise<void>)[] = [],
        notifications: RuntimeAttemptTerminal[] = [],
        publications: unknown[] = [],
        interrupted = new Error("publication interrupted before center acceptance");
      let rejectPublication = true,
        closeBeforeAdmission = recovery === "timer",
        launches = 0;
      // CH1 prepares host Git facts before the writer queue. Observe that actual
      // enqueue boundary. The timer case needs one callback each for closure, exhaustion and replay.
      const expectedQueued = recovery === "timer" ? 3 : 1;
      let notifyQueued: () => void;
      const queued = new Promise<void>((resolve) => {
        notifyQueued = resolve;
      });
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const openContext = () => {
        const context = {
          processes: new Map(),
          exiting: new Set(),
          runtimeSpawnError,
          input: {
            rootDir: root,
            now: () => "2099-01-01T00:00:00.000Z",
            schedule: (work: () => void | Promise<void>) => {
              queue.push(work);
              if (queue.length === expectedQueued) notifyQueued();
            },
            remote: {
              readDispatchLifecycle: (query) => cell.readDispatchLifecycle(query),
              readRuntimeSession: async (runtimeSessionId) =>
                (await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId })).session,
            },
            onAttemptTerminal: async (terminal: RuntimeAttemptTerminal) => {
              notifications.push(terminal);
            },
          },
          publishRuntimeEvent: async (type, payload, opId, eventBinding, resultBody) => {
            const exhaustion =
              type === "runtime_session_outcome_observed" && payload.attempt?.fallbackState === "exhausted";
            if (exhaustion) publications.push({ type, payload, opId, resultBody });
            assert.deepEqual(
              readDispatchStream(root, dispatchId)?.terminalOutcome?.payload,
              payload,
              "the exact terminal must be durable before publication",
            );
            if (exhaustion && rejectPublication) throw interrupted;
            const receipt = await cell.runtimeIngress(
              { kind: "event", type, payload, opId, resultBody },
              { ...eventBinding, identityAuthorization: binding.identityAuthorization },
            );
            assert.ok(["applied", "no_changes"].includes(String(receipt.outcome)), JSON.stringify(receipt));
            return { receipt, ...(receipt.event ? { event: receipt.event } : {}) };
          },
          reconcileFallback: (id) =>
            scheduleFallbackContinuation({
              context,
              ...{ closed: () => false },
              dispatchId: id,
              launch: async () => {
                launches += 1;
                if (closeBeforeAdmission) {
                  closeBeforeAdmission = false;
                  throw new RuntimeBoundaryError("RUNTIME_CLOSING", "runtime closed before slot admission", 503);
                }
                if (rejectPublication) throw new Error("successor admission refused");
                return {};
              },
            }),
        } as RuntimeSpawnerContext;
        return context;
      };
      const firstContext = openContext();
      for (let index = 0; index < expectedQueued; index++) await firstContext.reconcileFallback(dispatchId);
      t.mock.timers.tick(0);
      await queued;
      assert.equal(queue.length, expectedQueued);
      if (recovery === "timer") {
        await queue.shift()!();
        const closing = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
        assert.ok(closing.status === "ready" && closing.rows[0]?.policy.fallbackPending);
        assert.deepEqual(readDispatchStream(root, dispatchId)?.terminalOutcome, stream.terminalOutcome);
        assert.equal(publications.length, 0, "closing a model slot queue must preserve the scheduled continuation");
      }
      await assert.rejects(queue.shift()!(), interrupted);
      const frozen = readDispatchStream(root, dispatchId)!.terminalOutcome!;
      assert.equal(frozen.payload.attempt?.fallbackState, "exhausted");
      const launchesBeforeReplay = recovery === "timer" ? 2 : 1;
      assert.equal(launches, launchesBeforeReplay);
      assert.equal(notifications.length, 0);
      assert.equal(path.basename(path.dirname(dispatchStreamPath(root, dispatchId)!)), "dispatches");
      const stillPending = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
      assert.ok(stillPending.status === "ready" && stillPending.rows[0]?.policy.fallbackPending);
      rejectPublication = false;
      const restarted = openContext();
      if (recovery === "reconcile") await restarted.reconcileFallback(dispatchId);
      else if (recovery === "adoption") assert.equal((await adoptRuntimes(restarted))[0]?.outcome, "settled");
      t.mock.timers.tick(0);
      while (queue.length) await queue.shift()!();
      assert.equal(launches, launchesBeforeReplay, "restart must not attempt another successor after exhaustion");
      assert.deepEqual(publications[1], publications[0], "replay preserves payload, body and operation identity");
      assert.equal(frozen.payload.resultRef, stream.terminalOutcome.payload.resultRef);
      assert.equal(frozen.body, stream.terminalOutcome.body);
      const closed = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
      assert.ok(closed.status === "ready" && closed.rows[0]?.policy.groupSettled);
      assert.equal(
        (await cell.read("repo.tasks.list")).rows.find((row) => row.taskId === taskId)?.snapshot.lease,
        null,
      );
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]?.runtimeSessionId, stream.header.runtimeSessionId);
      assert.equal(notifications[0]?.endedAt, frozen.payload.endedAt);
      assert.equal(path.basename(path.dirname(dispatchStreamPath(root, dispatchId)!)), "archive");
      await openContext().reconcileFallback(dispatchId);
      await adoptRuntimes(openContext());
      assert.equal(notifications.length, 1, "settled groups do not notify twice");
      const releases = (await readFixtureEvents(repoId, root)).filter(
        (event) =>
          event.taskId === taskId &&
          event.type === "lease_released" &&
          event.actor.executor?.id === `runtime-session:${stream.header.runtimeSessionId}`,
      );
      assert.equal(releases.length, 1, "only the matching runtime lease is released once");
    } finally {
      t.mock.timers.reset();
      await cell.close();
      removeTempRepository(root);
    }
  });
}

async function readFixtureEvents(repoId: string, rootDir: string) {
  const reader = makeTaskEventReader({ repoId, rootDir });
  try {
    return reader.read().events;
  } finally {
    await reader.drain();
  }
}

async function installAgent(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  agentId: string,
  providers: readonly { readonly instance: string }[],
  runtimeKind: "codex" | "devin" = "codex",
): Promise<void> {
  setFixtureAgentBinding(cell.status().rootDir, agentId, providers[0]!.instance);
  const settings = (await cell.read("repo.settings.read")) as {
    readonly settings?: { readonly runtime?: { readonly allowedInstances?: readonly string[] } };
  };
  const allowedInstances = [
    ...new Set([...(settings.settings?.runtime?.allowedInstances ?? []), ...providers.map(({ instance }) => instance)]),
  ];
  const configured = await cell.run(
    {
      kind: "settings-update",
      runtimeAllowedInstances: allowedInstances,
      runtimeProviderRoundBackoffBaseSeconds: 0,
      runtimeProviderRoundBackoffMaxSeconds: 0,
      runtimeProviderMaxRetries: 0,
    },
    binding,
  );
  assert.ok(["applied", "no_changes"].includes(String(configured.outcome)), JSON.stringify(configured));
  const receipt = await cell.run(
    {
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: agentId,
        name: agentId,
        instructions: "Execute the assigned mission.",
        runtimes: [{ type: runtimeKind, model: "provider-success-model" }],
      },
    },
    binding,
  );
  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
}

async function startTask(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  rootDir: string,
  taskId: string,
  executionId: string,
): Promise<void> {
  const created = await cell.run({ kind: "task-create", taskId, title: taskId }, binding);
  assert.equal(created.outcome, "applied");
  await waitForFixturePublication(cell, created.opId, binding);
  await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
  );
  assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied");
}

function assertAttemptChain(rows: readonly TaskDispatchRow[], providers: readonly string[]): void {
  assert.deepEqual(
    rows.map(({ attemptIndex }) => attemptIndex),
    providers.map((_, index) => index),
  );
  assert.deepEqual(
    rows.map(({ provider }) => provider.instance),
    providers,
  );
  assert.equal(new Set(rows.map(({ attemptGroupId }) => attemptGroupId)).size, 1);
  assert.equal(rows[0]?.nextDispatchId, rows[1]?.dispatchId);
}

/** The ACP-family fixtures ride the devin kind; everything else stays codex. */
function acpKind(instanceId: string): "codex" | "devin" {
  return instanceId.startsWith("provider-acp-") ? "devin" : "codex";
}

function installationFor(kind: "codex" | "devin"): RuntimeInstallationWitness {
  return { ...installation, kindId: kind };
}

function runtimeInstance(instanceId: string, kind: "codex" | "claude" | "devin" = "codex"): RuntimeInstanceSummary {
  const bare = instanceId.startsWith("provider-bare-"),
    crossKind = instanceId === "provider-bare-cross-kind",
    defaultModel = bare
      ? instanceId === "provider-bare-other-model"
        ? "other-model"
        : "bare-model"
      : `${instanceId}-model`;
  return {
    schemaVersion: 2,
    instanceId,
    name: instanceId,
    kindId: crossKind ? "claude" : kind,
    installationId: installation.installationId,
    providerId: instanceId,
    models: [defaultModel, "provider-success-model"],
    defaultModel,
    enabled: true,
    permissionMode: "read-only",
    codex: {
      reasoningEffort: null,
      fast: false,
      baseUrl: null,
      baseUrlConfigured: false,
      wire_api: null,
      requires_openai_auth: null,
      http_headers: null,
    },
    authMode: "subscription",
    authState: "configured",
    authReadiness: { status: "ready", code: null, hint: null },
    isolationState: "enforced",
  };
}

function definition(instanceId: string, model: string, kind: "codex" | "devin" = "codex"): AgentDefinitionSnapshot {
  return {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId,
    installationId: installation.installationId,
    kindId: kind,
    providerId: "openai",
    model,
    reasoningEffort: null,
    fast: false,
    endpointKind: "official",
    baseUrlHash: null,
    authMode: "subscription",
  };
}

function fakeProcess(pid: number, behavior: Behavior, resetAt = "2099-01-01T00:00:00.000Z"): RuntimeProcess {
  let output: ((chunk: string) => void) | null = null,
    errorOutput: ((chunk: string) => void) | null = null,
    exit: ((code: number | null) => void) | null = null,
    terminated = false;
  return {
    pid,
    onOutput: (listener) => {
      output = listener;
    },
    onErrorOutput: (listener) => {
      errorOutput = listener;
    },
    onExit: (listener) => {
      exit = listener;
      setImmediate(() => {
        if (terminated) return;
        if (behavior === "task_input") {
          errorOutput?.("Task input file missing: mission.md\n");
          exit?.(1);
          return;
        }
        if (behavior === "model_error" || behavior === "policy_error") {
          output?.(
            JSON.stringify({
              type: "turn.failed",
              error:
                behavior === "model_error"
                  ? { code: "unknown_model", message: "model_not_found" }
                  : { http_status: 403, message: "content policy rejected the request" },
            }) + "\n",
          );
          exit?.(1);
          return;
        }
        if (behavior === "stderr_fail") {
          // Preserve bounded/redacted provider diagnostics coverage using an explicit service fault.
          output?.(
            JSON.stringify({
              type: "turn.failed",
              error: {
                http_status: 503,
                message: "PROVIDER-STDERR-FIRST-LINE startup log\nPROVIDER-STDERR-RAW-LINE-3",
              },
            }) + "\n",
          );
          errorOutput?.(
            [
              "PROVIDER-STDERR-FIRST-LINE startup log",
              ...Array.from({ length: 40 }, (_, index) => `PROVIDER-STDERR-RAW-LINE-${String(index + 2)}`),
            ].join("\n") + "\n",
          );
          exit?.(1);
          return;
        }
        if (
          behavior === "acp_stream_error" ||
          behavior === "acp_model_error" ||
          behavior === "acp_protocol_error" ||
          behavior === "acp_success"
        ) {
          const sessionId = `acp-${String(pid)}`,
            acpFrames =
              behavior === "acp_success"
                ? [
                    { type: "acp.session", sessionId, modes: ["read-only"], currentMode: "read-only" },
                    {
                      type: "acp.update",
                      sessionId,
                      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
                    },
                    { type: "acp.result", sessionId, stopReason: "end_turn", finalText: "done" },
                  ]
                : [
                    { type: "acp.session", sessionId, modes: ["read-only"], currentMode: "read-only" },
                    // The stream-error case is the startup-fallback positive control.
                    // CH1's all-kind matrix separately refuses post-tool server/stream faults.
                    ...(behavior === "acp_stream_error"
                      ? []
                      : [
                          {
                            type: "acp.update",
                            sessionId,
                            update: {
                              sessionUpdate: "tool_call",
                              kind: "execute",
                              toolCallId: "call-1",
                              title: "Read file",
                              status: "pending",
                            },
                          },
                        ]),
                    {
                      type: "acp.error",
                      sessionId,
                      message:
                        behavior === "acp_stream_error"
                          ? "Internal error"
                          : behavior === "acp_model_error"
                            ? "ACP session does not offer model provider-success-model; offered: other-model"
                            : "Invalid params: cwd is required",
                    },
                  ];
          output?.(acpFrames.map((frame) => JSON.stringify(frame)).join("\n") + "\n");
          exit?.(0);
          return;
        }
        const frames =
          behavior === "empty_success"
            ? []
            : behavior === "request_unavailable"
              ? [
                  { type: "thread.started", thread_id: `provider-${pid}` },
                  {
                    type: "turn.failed",
                    error: { code: "request_unavailable", message: "request_unavailable" },
                  },
                ]
              : behavior === "429" || behavior === "429-reset"
                ? [
                    { type: "thread.started", thread_id: `provider-${pid}` },
                    {
                      type: "turn.failed",
                      error: {
                        http_status: 429,
                        code: "rate_limit",
                        message: "quota exhausted OPENAI_API_KEY=sk-provider-fallback-secret",
                        ...(behavior === "429-reset" ? { resetAt } : {}),
                      },
                    },
                  ]
                : behavior === "429-rate"
                  ? [
                      { type: "thread.started", thread_id: `provider-${pid}` },
                      {
                        type: "turn.failed",
                        error: { http_status: 429, code: "rate_limit", message: "rate limit reached" },
                      },
                    ]
                  : [
                      { type: "thread.started", thread_id: `provider-${pid}` },
                      ...(behavior === "success"
                        ? [{ type: "item.completed", item: { id: "write", type: "file_change", status: "completed" } }]
                        : []),
                      { type: "item.completed", item: { id: "message", type: "agent_message", text: "done" } },
                      { type: "turn.completed" },
                    ];
        if (frames.length) output?.(`${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`);
        exit?.(behavior === "429" || behavior === "429-reset" || behavior === "request_unavailable" ? 1 : 0);
      });
    },
    terminate: () => {
      terminated = true;
    },
  };
}

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, ...args]);
}
