// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyRuntimeExit } from "../src/daemon-host/runtime-provider-fault.ts";
import { isProviderFailureClassification } from "../src/daemon-host/runtime-fallback-contract.ts";
import { settleFallbackAttempt } from "../src/daemon-host/runtime-spawn-fallback.ts";
import { failed } from "../src/daemon-host/repo-cell-settlement.ts";
import { runtimeMissionName } from "../src/daemon-host/runtime-spawn-mission.ts";
import { createRuntimeInstanceDispatchState } from "../src/daemon-host/runtime-instance-selection.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { readAllPendingSteerReceipts, recordPendingSteerReceipt } from "../src/daemon-host/dispatch-steer-state.ts";
import { exitNotificationCwd, runtimeResultText } from "../src/daemon-host/runtime-spawn-settlement.ts";
import { publishExit } from "./runtime-spawn-settlement.fixtures.ts";
import {
  attachActiveRuntime,
  disposeActiveRuntimeObservations,
  settleStalledRuntime,
} from "../src/daemon-host/runtime-spawn-active.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import type { ActiveRuntime, RuntimeAttemptTerminal } from "../src/daemon-host/runtime-spawn-types.ts";
import { active, tasklessSettlementRuntime } from "./runtime-spawn-settlement.fixtures.ts";
import { lifecycleReadFor } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("exit notification falls back to the repository root after a managed worktree is removed", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-exit-notification-cwd-")),
    worktree = path.join(rootDir, ".worktrees", ".review", "task", "commit");
  try {
    mkdirSync(worktree, { recursive: true });
    assert.equal(exitNotificationCwd(worktree, rootDir), worktree);
    rmSync(path.join(rootDir, ".worktrees"), { recursive: true, force: true });
    assert.equal(existsSync(worktree), false);
    assert.equal(exitNotificationCwd(worktree, rootDir), rootDir);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("path-like or textual runtime missions produce an actionable receipt without exposing the input", (context) => {
  const expectation =
    "Expected a bare mission id. Publish the text as a mission document with " +
    "ha task artifact add <task-id> --source <file> --destination <workspace-relative-task-package>/artifacts/missions/<name>.md, " +
    "then retry ha agent run <agent-id> --task <task-id> --mission <name>; " +
    "update a published mission at its package path with ha doc sync --submit --path <task-package>/artifacts/missions/<name>.md.";
  let error: unknown;
  try {
    runtimeMissionName("tasks/task-owner/artifacts/missions/continue-01.md");
  } catch (caught) {
    error = caught;
  }
  const receipt = failed("op-runtime-mission", error);
  assert.equal(receipt.code, "invalid_runtime_mission");
  assert.deepEqual(receipt.diagnostic, {
    kind: "validation",
    entity: "runtime mission",
    field: "mission",
    actual: "path-like value",
    expectation,
  });
  context.diagnostic(`invalid_runtime_mission receipt=${JSON.stringify(receipt)}`);
  let textError: unknown;
  try {
    runtimeMissionName("mission text");
  } catch (caught) {
    textError = caught;
  }
  const textReceipt = failed("op-runtime-mission-text", textError);
  assert.equal(textReceipt.code, "invalid_runtime_mission");
  assert.deepEqual(textReceipt.diagnostic, {
    kind: "validation",
    entity: "runtime mission",
    field: "mission",
    actual: "invalid mission id",
    expectation,
  });
});

test("exit zero without a declared delivery witness is stopped when the worker reported a final message", () => {
  const result = classifyRuntimeExit(active({ protocolError: true, finalText: "stopped at checkpoint" }), 0);
  assert.equal(result.outcome, "stopped");
});

test("exit zero without final output is unknown even when write or plan heuristics are present", () => {
  const result = classifyRuntimeExit(active({ writeItemObserved: false, planObserved: false }), 0);
  assert.equal(result.outcome, "unknown");
});

test("exit zero without final output remains unknown despite an internal plan heuristic", () => {
  assert.equal(
    classifyRuntimeExit(active({ writeItemObserved: true, planObserved: true, planIncomplete: true }), 0).outcome,
    "unknown",
  );
});

test("a stalled dispatch is classified as dispatch_stalled, not a provider fault", () => {
  const result = classifyRuntimeExit(
    active({
      stalledAt: "2026-10-24T00:05:00.000Z",
      stallTimeoutMs: 30_000,
      lastProgressAtMs: Date.parse("2026-10-24T00:04:30.000Z"),
    }),
    null,
  );
  assert.equal(result.outcome, "failed");
  assert.equal(result.classification, "dispatch_stalled");
  assert.equal(isProviderFailureClassification(result.classification), false);
  assert.match(result.reason, /30,?000 ms/u);
});

test("F1: an exit without process-group stop proof retains node-local instance load", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-node-load-stop-proof-"));
  try {
    const runtime = tasklessSettlementRuntime(rootDir, "worker result"),
      dispatchState = createRuntimeInstanceDispatchState();
    Object.assign(runtime, { process: { ...runtime.process, pid: process.pid } });
    dispatchState.activate(runtime.runtimeSessionId, runtime.instanceId);
    const context = {
      dispatchState,
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: { rootDir },
      runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      publishRuntimeEvent: async () => assert.fail("unproven process groups cannot settle"),
    } as unknown as RuntimeSpawnerContext;
    await assert.rejects(publishExit(context, runtime, 0), { code: "runtime_process_group_unproven" });
    assert.equal(dispatchState.readActiveLoads().get(runtime.instanceId), 1);
    assert.equal(runtime.exitSettlement, undefined, "stop proof may be retried without losing node load");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("stalled settlement never enters the provider fallback chain", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-stalled-fallback-"));
  try {
    const runtime = tasklessSettlementRuntime(rootDir, "partial work");
    Object.assign(runtime, { stalledAt: "2026-10-24T00:05:00.000Z", stallTimeoutMs: 30_000 });
    const terminals: RuntimeAttemptTerminal[] = [],
      context: RuntimeSpawnerContext = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          repoId: "canonical",
          rootDir,
          now: () => "2026-10-24T00:05:01.000Z",
          stream: { publish: () => ({}) },
          remote: {
            archive: async () => ({ outcome: "applied" }),
            readDispatchLifecycle: lifecycleReadFor([
              {
                runtimeSessionId: runtime.runtimeSessionId,
                dispatchId: runtime.dispatchId,
                instanceId: runtime.instanceId,
                process: "alive",
              },
            ]),
          },
          onAttemptTerminal: async (terminal: RuntimeAttemptTerminal) => terminals.push(terminal),
        },
        resultMediaType: "text/markdown",
        runtimeResultText: () => "partial work",
        markProtocolError: () => undefined,
        publishRuntimeEvent: async () => ({}),
        settleFallback: (activeRuntime: ActiveRuntime, attempt, terminal) =>
          settleFallbackAttempt(context, activeRuntime, attempt, terminal),
      } as unknown as RuntimeSpawnerContext;
    await publishExit(context, runtime, null);
    assert.equal(terminals.length, 1, "a stalled attempt reaches the terminal hook, not a fallback");
    assert.equal(terminals[0]?.outcome, "failed");
    assert.match(String(terminals[0]?.reason), /stalled/u);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a late provider exit after cancellation does not publish a second terminal", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-cancel-settlement-once-"));
  try {
    const runtime = tasklessSettlementRuntime(rootDir, "worker stopped"),
      packageRoot = path.join(rootDir, "harness", "tasks", "task-owner");
    mkdirSync(path.join(packageRoot, "artifacts", "rulings"), { recursive: true });
    writeFileSync(
      path.join(packageRoot, "artifacts", "rulings", `${runtime.dispatchId}.md`),
      `---\nruling: awaiting\nquestion: ${"Should the worker stop for the owner?"}\noptions:\n  - Wait\n---\n`,
    );
    Object.assign(runtime, {
      cancelRequested: true,
      cancelOpId: "runtime-cancel:escalation",
      cwd: rootDir,
      task: { taskId: "task-owner", executionId: "execution-owner", leaseVersion: 1 },
    });
    const published: string[] = [],
      outcomes: Record<string, unknown>[] = [],
      context = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          repoId: "canonical",
          rootDir,
          now: () => "2026-10-24T00:05:01.000Z",
          stream: { publish: () => ({}) },
          remote: {
            archive: async () => ({ outcome: "applied" }),
            taskContext: async (...args: unknown[]) => {
              assert.equal(args[4], "settlement", "an exit must not require fresh mission context");
              return { packageRoot };
            },
          },
        },
        resultMediaType: "text/markdown",
        runtimeResultText: () => "worker stopped",
        markProtocolError: () => undefined,
        publishRuntimeEvent: async (type: string, payload: Record<string, unknown> = {}) => {
          published.push(type);
          if (type === "runtime_session_outcome_observed") outcomes.push(payload);
          return {};
        },
        settleFallback: async () => undefined,
      } as unknown as RuntimeSpawnerContext;

    await Promise.all([publishExit(context, runtime, null), publishExit(context, runtime, null)]);

    assert.deepEqual(published, ["runtime_session_exited", "runtime_session_outcome_observed"]);
    assert.equal(outcomes[0]?.outcome, "stopped");
    assert.equal((outcomes[0]?.attempt as Record<string, unknown>)?.classification, "awaiting_ruling");
    assert.equal(context.exiting.size, 0);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a rejected in-flight exit settlement can be retried by the next provider callback", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-settlement-retry-"));
  try {
    const runtime = tasklessSettlementRuntime(rootDir, "worker result"),
      published: string[] = [];
    let failSettlementOnce = true;
    const context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => "2026-10-24T00:05:01.000Z",
        reclaimRuntimeTempDirectory: () => {
          if (failSettlementOnce) {
            failSettlementOnce = false;
            throw new Error("simulated interruption before terminal persistence");
          }
          return null;
        },
        stream: { publish: () => ({}) },
        remote: { archive: async () => ({ outcome: "applied" }) },
      },
      resultMediaType: "text/markdown",
      runtimeResultText: () => "worker result",
      markProtocolError: () => undefined,
      publishRuntimeEvent: async (type: string) => {
        published.push(type);
        return {};
      },
      settleFallback: async () => undefined,
    } as unknown as RuntimeSpawnerContext;

    await assert.rejects(publishExit(context, runtime, 0), /simulated interruption/u);
    assert.equal(runtime.exitSettlement, undefined, "a rejected single-flight slot is cleared for retry");
    assert.equal(context.exiting.size, 0, "an interrupted settlement releases its in-progress guard");

    await publishExit(context, runtime, 0);
    assert.deepEqual(published, ["runtime_session_exited", "runtime_session_outcome_observed"]);
    assert.ok(runtime.exitSettlement, "the completed terminal promise absorbs late callbacks");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("the idle watchdog reaches stalled settlement and dispatch_stalled after the frozen deadline", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-stalled-watchdog-"));
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  try {
    const nowMs = 10_000;
    Date.now = () => nowMs;
    const timerCallbacks: Array<() => void> = [];
    globalThis.setTimeout = ((callback: () => void) => {
      timerCallbacks.push(callback);
      return { unref: () => undefined } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = (() => undefined) as typeof clearTimeout;
    const dispatchId = "dispatch_333333333333333333333333",
      stalledAt: string[] = [],
      baseStream = openDispatchStream(rootDir, {
        dispatchId,
        runtimeSessionId: "runtime-stalled-watchdog",
        startedAt: "2026-10-24T00:00:00.000Z",
      }),
      stream = {
        ...baseStream,
        appendStalled: (occurredAt: string) => {
          stalledAt.push(occurredAt);
          baseStream.appendStalled(occurredAt);
        },
      },
      runtime = active({
        process: {
          pid: 4321,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
          terminateTree: async () => undefined,
        },
        runtimeSessionId: "runtime-stalled-watchdog",
        dispatchId,
        stream,
        cwd: rootDir,
        binding: {
          actor: {
            principal: { personId: "operator" },
            executor: { kind: "agent", id: "runtime-session:runtime-stalled-watchdog" },
          },
          source: "local" as const,
        },
        lastProgressAtMs: 0,
        stallTimeoutMs: 10_000,
        providerOutcome: "succeeded",
        finalText: null,
        task: null,
      });
    const fallbackAttempts: Record<string, unknown>[] = [],
      scheduled: Array<() => void | Promise<void>> = [],
      context = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          repoId: "canonical",
          rootDir,
          now: () => "2026-10-24T00:00:10.000Z",
          stream: { publish: () => ({}) },
          remote: {
            archive: async () => ({ outcome: "applied" }),
            readDispatchLifecycle: lifecycleReadFor([
              {
                runtimeSessionId: runtime.runtimeSessionId,
                dispatchId: runtime.dispatchId,
                instanceId: runtime.instanceId,
                process: "alive",
              },
            ]),
          },
          schedule: (work: () => void | Promise<void>) => scheduled.push(work),
        },
        resultMediaType: "text/plain; charset=utf-8",
        runtimeResultText: () => "",
        markProtocolError: () => undefined,
        publishRuntimeEvent: async () => ({}),
        publishExit: (activeRuntime: ActiveRuntime, code: number | null) => publishExit(context, activeRuntime, code),
        settleFallback: async (_active: unknown, attempt: Record<string, unknown>) => fallbackAttempts.push(attempt),
      } as unknown as RuntimeSpawnerContext;

    attachActiveRuntime(context, runtime);
    assert.equal(timerCallbacks.length, 1, "watchdog arms one fake timer at attachment");
    timerCallbacks.shift()!();
    assert.equal(scheduled.length, 1, "timer schedules settlement through the daemon boundary");
    await scheduled.shift()!();

    assert.deepEqual(stalledAt, ["2026-10-24T00:00:10.000Z"]);
    assert.equal(runtime.stalledAt, "2026-10-24T00:00:10.000Z");
    assert.equal(fallbackAttempts[0]?.classification, "dispatch_stalled");
    disposeActiveRuntimeObservations(runtime);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    removeTempRepository(rootDir);
  }
});

test("taskless settlement requires the provider's completed turn and final result", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-taskless-witness-"));
  try {
    for (const sample of [
      { finalText: "completed result", expected: "succeeded" },
      { finalText: null, expected: "unknown" },
    ] as const) {
      const outcomes: Record<string, unknown>[] = [],
        runtime = tasklessSettlementRuntime(rootDir, sample.finalText),
        context = {
          exiting: new Set<string>(),
          processes: new Map([[runtime.runtimeSessionId, runtime]]),
          input: {
            repoId: "canonical",
            rootDir,
            now: () => "2026-09-29T00:01:00.000Z",
            stream: { publish: () => ({}) },
            remote: { archive: async () => ({ outcome: "applied" }) },
          },
          resultMediaType: "text/markdown",
          runtimeResultText: () => sample.finalText ?? "",
          markProtocolError: () => undefined,
          publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
            if (type === "runtime_session_outcome_observed") outcomes.push(payload);
            return {};
          },
          settleFallback: async () => undefined,
        } as unknown as RuntimeSpawnerContext;
      await publishExit(context, runtime, 0);
      assert.equal(outcomes[0]?.outcome, sample.expected);
    }
  } finally {
    removeTempRepository(rootDir);
  }
});

test("completed provider turn without final text stays unknown without a protocol error", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-empty-final-turn-"));
  try {
    const outcomes: Record<string, unknown>[] = [],
      bodies: string[] = [],
      runtime = tasklessSettlementRuntime(rootDir, null),
      protocolErrors: string[] = [];
    runtime.providerSessionId = "provider-session";
    runtime.providerOutcome = "succeeded";
    runtime.toolCallObserved = true;
    runtime.toolCallCount = 4;
    runtime.workspaceActivityCount = 2;
    const context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => "2026-09-29T00:01:00.000Z",
        stream: { publish: () => ({}) },
        remote: {
          archive: async () => ({ outcome: "applied" }),
          readDispatchLifecycle: lifecycleReadFor([
            {
              runtimeSessionId: runtime.runtimeSessionId,
              dispatchId: runtime.dispatchId,
              instanceId: runtime.instanceId,
              process: "alive",
            },
          ]),
        },
      },
      resultMediaType: "text/markdown",
      runtimeResultText: () => "",
      markProtocolError: (activeRuntime: ActiveRuntime) => protocolErrors.push(activeRuntime.runtimeSessionId),
      publishRuntimeEvent: async (
        type: string,
        payload: Record<string, unknown>,
        _opId: string,
        _binding: unknown,
        body?: string,
      ) => {
        if (type === "runtime_session_outcome_observed") outcomes.push(payload);
        if (typeof body === "string") bodies.push(body);
        return {};
      },
      settleFallback: async () => undefined,
    } as unknown as RuntimeSpawnerContext;

    await publishExit(context, runtime, 0);

    assert.equal(outcomes[0]?.outcome, "unknown");
    assert.equal((outcomes[0]?.attempt as Record<string, unknown>)?.classification, "completed_without_final_text");
    assert.match(String(outcomes[0]?.resultRef), /sha256/u);
    assert.match(bodies[0] ?? "", /4 tool calls and 2 workspace change events/u);
    assert.match(bodies[0] ?? "", /Dispatch transcript:/u);
    assert.deepEqual(protocolErrors, []);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("reviewer exit on superseded cut settles as superseded instead of failed", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-reviewer-superseded-"));
  try {
    const terminals: RuntimeAttemptTerminal[] = [];
    const taskId = "task-reviewer-superseded";
    const executionId = "exec-reviewer-superseded-r1";
    const replacementId = "exec-reviewer-superseded-r2";
    const runtimeSessionId = "runtime-reviewer-superseded";
    const stream = openDispatchStream(rootDir, {
      dispatchId: "dispatch_0123456789abcdef01234567",
      startedAt: "2026-10-22T00:00:00.000Z",
    });
    const runtime = active({
      process: {
        pid: 2_147_483_647,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
      },
      runtimeSessionId,
      dispatchOpId: "dispatch-op-reviewer-superseded",
      binding: {
        actor: {
          principal: { kind: "human", id: "operator" } as never,
          executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
        },
        source: "local" as const,
      },
      task: { taskId, executionId, leaseVersion: 1 },
      role: "reviewer",
      cwd: rootDir,
      stream,
      finalText: "Review finished but registration was rejected as superseded",
      cancelBinding: null,
      cancelOpId: null,
    });
    const outcomes: Record<string, unknown>[] = [];
    const snapshot = {
      task: { iteration: 1 },
      executions: [
        { executionId, iteration: 0, state: "returned", submission: { commitSha: "sha1" } },
        { executionId: replacementId, iteration: 1, state: "submitted", submission: { commitSha: "sha2" } },
      ],
      reviews: [],
    };
    const context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => "2026-10-22T00:01:00.000Z",
        stream: { publish: () => ({}) },
        remote: {
          archive: async () => ({ outcome: "applied" }),
        },
        projection: {
          read: (id: string) => (id === taskId ? { snapshot, packagePath: "harness/tasks/task-test" } : null),
        },
      },
      requiredRuntimeProjection: (input: { readonly projection: unknown }) => input.projection,
      resultMediaType: "text/markdown",
      runtimeResultText: () => "Review output",
      markProtocolError: () => undefined,
      publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
        if (type === "runtime_session_outcome_observed") outcomes.push(payload);
        return {};
      },
      settleFallback: async (_activeRuntime: unknown, _attemptOutcome: unknown, terminal: RuntimeAttemptTerminal) => {
        terminals.push(terminal);
      },
    } as unknown as RuntimeSpawnerContext;

    await publishExit(context, runtime, 0);

    assert.equal(terminals.length, 1);
    assert.equal(terminals[0]?.outcome, "superseded");
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0]?.outcome, "stopped");
    assert.equal(outcomes[0]?.reasonCode, "review_cut_superseded");
    assert.match(String((outcomes[0]?.attempt as { readonly reason?: string })?.reason), /superseded/u);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("settlement reclaims the run's per-instance temp directory", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-settlement-temp-reclaim-"));
  try {
    const reclaimed: readonly [string, string][] = [],
      runtime = tasklessSettlementRuntime(rootDir, "temp reclaimed"),
      context = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          repoId: "canonical",
          rootDir,
          now: () => "2026-10-11T00:01:00.000Z",
          stream: { publish: () => ({}) },
          remote: { archive: async () => ({ outcome: "applied" }) },
          reclaimRuntimeTempDirectory: (instanceId: string, runtimeSessionId: string) => {
            reclaimed.push([instanceId, runtimeSessionId]);
            return null;
          },
        },
        resultMediaType: "text/markdown",
        runtimeResultText: () => "temp reclaimed",
        markProtocolError: () => undefined,
        publishRuntimeEvent: async () => ({}),
        settleFallback: async () => undefined,
      } as unknown as RuntimeSpawnerContext;
    await publishExit(context, runtime, 0);
    assert.deepEqual(reclaimed, [["provider-a", runtime.runtimeSessionId]]);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a temp reclaim failure is carried into the terminal body, not swallowed", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-settlement-temp-reclaim-failed-"));
  try {
    const runtime = tasklessSettlementRuntime(rootDir, "reclaim refused"),
      outcomeBodies: string[] = [],
      context = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          repoId: "canonical",
          rootDir,
          now: () => "2026-10-11T00:01:00.000Z",
          stream: { publish: () => ({}) },
          remote: { archive: async () => ({ outcome: "applied" }) },
          reclaimRuntimeTempDirectory: () => new Error("EBUSY: resource busy or locked"),
        },
        resultMediaType: "text/markdown",
        runtimeResultText: () => "reclaim refused",
        markProtocolError: () => undefined,
        publishRuntimeEvent: async (
          _type: string,
          payload: Record<string, unknown>,
          _opId: string,
          _binding: unknown,
          body?: string,
        ) => {
          if (body !== undefined && payload.resultRef !== undefined) outcomeBodies.push(body);
          return {};
        },
        settleFallback: async () => undefined,
      } as unknown as RuntimeSpawnerContext;
    await publishExit(context, runtime, 0);
    assert.equal(
      outcomeBodies.some((body) => /Per-run temp directory reclaim failed: EBUSY: resource busy or locked/u.test(body)),
      true,
      `terminal bodies: ${JSON.stringify(outcomeBodies)}`,
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("settlement keeps the cache-write counter out of the kernel event metrics copy", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-settlement-metrics-copy-"));
  try {
    const outcomes: Record<string, unknown>[] = [],
      metricsRecords: Record<string, unknown>[] = [],
      archivedRecords: Record<string, unknown>[] = [],
      runtime = {
        ...tasklessSettlementRuntime(rootDir, "counters settle"),
        task: { taskId: "task_000000000000000000000001", executionId: "exe_000000000000000000000001" },
        inputTokens: 110,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        outputTokens: 25,
        toolCallCount: 1,
        usageReported: true,
        compacted: false,
        rawUsage: { cache_creation_input_tokens: 10 },
        stream: {
          ref: "runtime-stream:dispatch-settlement-metrics-copy",
          appendAttemptOutcome: () => undefined,
          appendTerminalOutcome: () => undefined,
          appendRuntimeMetrics: (record: Record<string, unknown>) => metricsRecords.push(record),
        } as never,
      } as ActiveRuntime,
      context = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          repoId: "canonical",
          rootDir,
          now: () => "2026-10-10T00:01:00.000Z",
          stream: { publish: () => ({}) },
          remote: {
            archive: async (archive: Record<string, unknown>) => {
              archivedRecords.push(archive);
              return { outcome: "applied" };
            },
          },
        },
        resultMediaType: "text/markdown",
        runtimeResultText: () => "counters settle",
        markProtocolError: () => undefined,
        publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
          if (type === "runtime_session_outcome_observed") outcomes.push(payload);
          return {};
        },
        settleFallback: async () => undefined,
      } as unknown as RuntimeSpawnerContext;
    await publishExit(context, runtime, 0);
    // Canonical runtimeMetrics stays strictly 6-key while top-level payload.cacheWriteTokens
    // carries itemized cache writes across both task-bound and taskless settlements (F15/F17/dec_659E15CF),
    // and RuntimeDispatchArchive stays free of runtimeMetrics.
    assert.deepEqual(outcomes[0]?.runtimeMetrics, {
      inputTokens: 110,
      cacheReadTokens: 20,
      outputTokens: 25,
      totalTokens: 135,
      toolCallCount: 1,
      usageUnavailable: false,
    });
    assert.equal(Object.keys((outcomes[0]?.runtimeMetrics as Record<string, unknown>) ?? {}).length, 6);
    assert.equal(outcomes[0]?.cacheWriteTokens, 10);
    assert.equal(Object.hasOwn(archivedRecords[0] ?? {}, "runtimeMetrics"), false);
    assert.deepEqual(metricsRecords[0], {
      inputTokens: 110,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      outputTokens: 25,
      totalTokens: 135,
      toolCallCount: 1,
      usageUnavailable: false,
      compacted: false,
      raw: { cache_creation_input_tokens: 10 },
    });
    // Taskless settlements (archive === null) also carry top-level payload.cacheWriteTokens (F17).
    const tasklessOutcomes: Record<string, unknown>[] = [];
    const tasklessRuntime = {
      ...runtime,
      task: null,
      exitSettlement: undefined,
      runtimeSessionId: "runtime-settlement-metrics-taskless",
      dispatchId: "dispatch_111111111111111111111111",
    } as ActiveRuntime;
    context.processes.set(tasklessRuntime.runtimeSessionId, tasklessRuntime);
    context.publishRuntimeEvent = async (type: string, payload: Record<string, unknown>) => {
      if (type === "runtime_session_outcome_observed") tasklessOutcomes.push(payload);
      return {};
    };
    await publishExit(context, tasklessRuntime, 0);
    assert.equal(archivedRecords.length, 1, "taskless settlement must not publish a RuntimeDispatchArchive");
    assert.equal(tasklessOutcomes[0]?.cacheWriteTokens, 10);
    assert.equal(Object.keys((tasklessOutcomes[0]?.runtimeMetrics as Record<string, unknown>) ?? {}).length, 6);
    // When the provider does not report cache writes, cacheWriteTokens stays omitted in both the
    // canonical event and the stream record so provenance remains "unreported".
    const unreportedOutcomes: Record<string, unknown>[] = [];
    const unreportedRuntime = {
      ...runtime,
      exitSettlement: undefined,
      runtimeSessionId: "runtime-settlement-metrics-unreported",
      dispatchId: "dispatch_222222222222222222222222",
      cacheWriteTokens: 0,
      rawUsage: { input_tokens: 110, output_tokens: 25 },
    } as ActiveRuntime;
    context.processes.set(unreportedRuntime.runtimeSessionId, unreportedRuntime);
    context.publishRuntimeEvent = async (type: string, payload: Record<string, unknown>) => {
      if (type === "runtime_session_outcome_observed") unreportedOutcomes.push(payload);
      return {};
    };
    await publishExit(context, unreportedRuntime, 0);
    assert.deepEqual(Object.keys((unreportedOutcomes[0]?.runtimeMetrics as Record<string, unknown>) ?? {}).sort(), [
      "cacheReadTokens",
      "inputTokens",
      "outputTokens",
      "toolCallCount",
      "totalTokens",
      "usageUnavailable",
    ]);
    assert.equal(Object.hasOwn(unreportedOutcomes[0] ?? {}, "cacheWriteTokens"), false);
    assert.equal(Object.hasOwn(archivedRecords[1] ?? {}, "runtimeMetrics"), false);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a read-only task attach requires its dispatch report, while a reviewer still requires registration", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-read-only-report-witness-"));
  try {
    for (const sample of [
      { report: true, role: null, expected: "succeeded" },
      { report: false, role: null, expected: "stopped" },
      { report: true, role: "reviewer", registered: false, expected: "failed" },
      { report: true, role: "reviewer", registered: true, expected: "failed" },
    ] as const) {
      const reviewerRegistered = "registered" in sample && sample.registered,
        outcomes: Record<string, unknown>[] = [],
        runtime = {
          ...tasklessSettlementRuntime(rootDir, "scan report"),
          task: { taskId: "task-read-only-scan", executionId: "exe-read-only-scan" },
          permissionMode: "read-only",
          role: sample.role,
          finalText: "scan report",
        } as ActiveRuntime,
        context = {
          exiting: new Set<string>(),
          processes: new Map([[runtime.runtimeSessionId, runtime]]),
          input: {
            repoId: "canonical",
            rootDir,
            now: () => "2026-10-07T00:01:00.000Z",
            stream: { publish: () => ({}) },
            projection: true,
            remote: { archive: async () => ({ outcome: "applied" }) },
          },
          requiredRuntimeStore: () => ({ readEvent: () => null }),
          requiredRuntimeProjection: () => ({
            read: () => ({
              packagePath: "tasks/task-read-only-scan",
              snapshot: {
                executions: [],
                reviews:
                  sample.role === "reviewer" && reviewerRegistered
                    ? [{ reviewId: `review-${runtime.dispatchId}` }]
                    : [],
              },
            }),
            readDocument: (documentPath: string) => ({
              document:
                sample.report && documentPath.endsWith("/artifacts/reports/dispatch_0123456789abcdef01234567.md")
                  ? { path: documentPath }
                  : null,
            }),
          }),
          resultMediaType: "text/markdown",
          runtimeResultText: () => "scan report",
          markProtocolError: () => undefined,
          publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
            if (type === "runtime_session_outcome_observed") outcomes.push(payload);
            return {};
          },
          settleFallback: async () => undefined,
        } as unknown as RuntimeSpawnerContext;
      await publishExit(context, runtime, 0);
      assert.equal(outcomes[0]?.outcome, sample.expected, JSON.stringify(sample));
      if (sample.role === "reviewer" && !reviewerRegistered) {
        assert.equal(outcomes[0]?.reasonCode, "review_result_missing");
        assert.match(
          String((outcomes[0]?.attempt as { readonly reason?: string })?.reason),
          /review-.*was not registered/u,
        );
      }
      if (sample.role === "reviewer" && reviewerRegistered) {
        const attempt = outcomes[0]?.attempt as { classification: string; reason: string };
        assert.equal(attempt.classification, "gate_red");
        assert.match(attempt.reason, /no successful local command evidence/u);
      }
    }
  } finally {
    removeTempRepository(rootDir);
  }
});

test("remote settlement reads a ruling from the worker cwd before the mirrored package", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-remote-ruling-worker-cwd-")),
    workerCwd = path.join(rootDir, "worker"),
    packagePath = "tasks/task-remote-ruling",
    dispatchId = "dispatch_0123456789abcdef01234567",
    rulingPath = path.join(workerCwd, "harness", ...packagePath.split("/"), "artifacts", "rulings", `${dispatchId}.md`),
    outcomes: Record<string, unknown>[] = [],
    bodies: string[] = [];
  try {
    mkdirSync(path.dirname(rulingPath), { recursive: true });
    writeFileSync(rulingPath, "---\nruling: awaiting\nquestion: Need the owner\n---\n");
    const runtime = {
        ...tasklessSettlementRuntime(workerCwd, "stopped"),
        dispatchId,
        cwd: workerCwd,
        task: { taskId: "task-remote-ruling", executionId: "execution-remote-ruling" },
      } as ActiveRuntime,
      context = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          repoId: "canonical",
          rootDir,
          now: () => "2026-10-07T00:01:00.000Z",
          stream: { publish: () => ({}) },
          remote: {
            archive: async () => ({ outcome: "applied" }),
            taskContext: async () => ({ packageRoot: path.join(rootDir, "harness", ...packagePath.split("/")) }),
          },
        },
        resultMediaType: "text/markdown",
        runtimeResultText: () => "worker stopped",
        markProtocolError: () => undefined,
        publishRuntimeEvent: async (type: string, payload: Record<string, unknown>, ...args: unknown[]) => {
          if (type === "runtime_session_outcome_observed") outcomes.push(payload);
          const body = args.at(-1);
          if (type === "runtime_session_outcome_observed" && typeof body === "string") bodies.push(body);
          return {};
        },
        settleFallback: async () => undefined,
      } as unknown as RuntimeSpawnerContext;
    await publishExit(context, runtime, 1);
    assert.equal(outcomes[0]?.outcome, "stopped");
    assert.equal((outcomes[0]?.attempt as { readonly classification?: string })?.classification, "awaiting_ruling");
    assert.match(bodies[0] ?? "", /artifacts\/rulings\/dispatch_0123456789abcdef01234567\.md/u);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("remote settlement keeps a late task exit ordinary when its execution is already gone", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-remote-ruling-no-execution-")),
    outcomes: Record<string, unknown>[] = [],
    runtime = {
      ...tasklessSettlementRuntime(rootDir, "worker stopped"),
      dispatchId: "dispatch_0123456789abcdef01234567",
      cwd: rootDir,
      task: { taskId: "task-remote-ruling", executionId: "execution-remote-ruling" },
    } as ActiveRuntime;
  try {
    const context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => "2026-10-07T00:01:00.000Z",
        stream: { publish: () => ({}) },
        remote: {
          archive: async () => ({ outcome: "applied" }),
          taskContext: async () => {
            throw Object.assign(new Error("The task has no current execution."), { code: "execution_missing" });
          },
        },
      },
      resultMediaType: "text/markdown",
      runtimeResultText: () => "worker stopped",
      markProtocolError: () => undefined,
      publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
        if (type === "runtime_session_outcome_observed") outcomes.push(payload);
        return {};
      },
      settleFallback: async () => undefined,
    } as unknown as RuntimeSpawnerContext;
    await publishExit(context, runtime, 0);
    assert.equal(outcomes[0]?.outcome, "stopped");
    assert.equal((outcomes[0]?.attempt as { readonly classification?: string })?.classification, "worker_stop");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a failed attempt persists a one-line reason that references the dispatch stream diagnostics", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-settlement-reason-")),
    outcomes: Record<string, unknown>[] = [],
    runtime = active({
      process: {
        pid: 2_147_483_647,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
      },
      runtimeSessionId: "runtime-settlement-reason",
      dispatchOpId: "reason-dispatch-op",
      binding: {
        actor: {
          principal: { kind: "human", id: "operator" },
          executor: { kind: "agent", id: "runtime-session:runtime-settlement-reason" },
        },
        source: "local",
      },
      task: null,
      schedule: null,
      cwd: rootDir,
      prompt: "settle this result",
      onExitCommand: null,
      reasoningEffort: null,
      fast: false,
      startedAt: "2026-09-03T00:00:00.000Z",
      stream: {
        ref: "file:.harness/runtime/dispatches/dispatch_0123456789abcdef01234567.jsonl",
        appendAttemptOutcome: (value) => outcomes.push(value),
        appendTerminalOutcome: () => undefined,
      } as never,
      buffer: "",
      durableOutputCount: 0,
      stdoutObserved: true,
      providerSessionId: "provider-session",
      resumeProviderSessionId: null,
      finalText: null,
      cancelBinding: null,
      cancelOpId: null,
      // decision/dec_FCD38D503B0C0752B83A417246/CH2: explicit service fault, not arbitrary stderr.
      providerFault: {
        code: "server_error",
        reason:
          "PROVIDER-STDERR-FIRST-LINE diagnostic\nPROVIDER-STDERR-RAW-SECOND-LINE\nPROVIDER-STDERR-RAW-THIRD-LINE",
      },
      errorBuffer:
        "PROVIDER-STDERR-FIRST-LINE diagnostic\nPROVIDER-STDERR-RAW-SECOND-LINE\nPROVIDER-STDERR-RAW-THIRD-LINE",
      toolCallObserved: false,
    }),
    context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => "2026-09-03T00:01:00.000Z",
        stream: { publish: () => ({}) },
        remote: { archive: async () => ({ outcome: "applied" }) },
      },
      resultMediaType: "text/markdown",
      runtimeResultText: () => "failed result",
      markProtocolError: () => undefined,
      publishRuntimeEvent: async () => ({}),
      settleFallback: async () => undefined,
    } as unknown as RuntimeSpawnerContext;
  try {
    await publishExit(context, runtime, 1);
    const outcome = outcomes[0] as { readonly classification: string; readonly reason: string };
    assert.equal(outcome.classification, "provider_fault");
    assert.equal(outcome.reason.includes("\n"), false, JSON.stringify(outcome.reason));
    assert.match(outcome.reason, /^PROVIDER-STDERR-FIRST-LINE diagnostic/u);
    assert.match(outcome.reason, /full diagnostics: file:\.harness\/runtime\/dispatches\//u);
    assert.doesNotMatch(outcome.reason, /PROVIDER-STDERR-RAW-SECOND-LINE/u);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime result text bounds provider failure diagnostics to one line plus the stream reference", () => {
  const failed_ = active({
      stream: { ref: "file:.harness/runtime/dispatches/dispatch_0123456789abcdef01234567.jsonl" } as never,
      errorBuffer:
        "PROVIDER-STDERR-FIRST-LINE diagnostic\nPROVIDER-STDERR-RAW-SECOND-LINE\nPROVIDER-STDERR-RAW-THIRD-LINE",
      failureText: null,
    }),
    text = runtimeResultText({} as never, failed_, 1, "failed");
  assert.match(text, /^Provider exited with code 1\. PROVIDER-STDERR-FIRST-LINE diagnostic/u);
  assert.match(text, /full stderr: file:\.harness\/runtime\/dispatches\//u);
  assert.doesNotMatch(text, /PROVIDER-STDERR-RAW-SECOND-LINE/u);
});

test("runtime result text caps provider frame failure text", () => {
  const failed_ = active({
      stream: { ref: "file:.harness/runtime/dispatches/dispatch_0123456789abcdef01234567.jsonl" } as never,
      errorBuffer: "",
      failureText: "F".repeat(5000),
    }),
    text = runtimeResultText({} as never, failed_, 1, "failed");
  assert.ok(text.length <= 1200, String(text.length));
});

test("runtime result text leads with a stray-write warning", () => {
  const runtime = active({
      cwd: "/repo/.worktrees/task_a",
      finalText: "delivered",
      strayWritePaths: ["/repo/packages/cli/src/index.ts"],
    }),
    text = runtimeResultText({ input: { rootDir: "/repo" } } as never, runtime, 0, "succeeded");
  assert.match(text, /^Stray write outside the worker worktree: /u);
  assert.match(text, /\/repo\/packages\/cli\/src\/index\.ts/u);
  assert.match(text, /\n\ndelivered$/u);
});

test("a taskless squad leader result is stopped without a delivery witness", () => {
  const result = classifyRuntimeExit(
    active({
      squadId: "core-squad",
      delegatedBy: null,
      finalText: JSON.stringify({ schema: "squad-decision/v1", action: "converged", report: "# Synthesis" }),
      writeItemObserved: false,
      planObserved: false,
    }),
    0,
  );
  assert.equal(result.outcome, "stopped");
});

test("a non-zero squad leader exit is failed even when its final text declares convergence", () => {
  const result = classifyRuntimeExit(
    active({
      squadId: "core-squad",
      delegatedBy: null,
      finalText: JSON.stringify({ schema: "squad-decision/v1", action: "converged", report: "# Synthesis" }),
      writeItemObserved: false,
      planObserved: false,
    }),
    1,
  );
  assert.equal(result.outcome, "failed");
});

for (const cancelled of [false, true])
  test(`remote reviewer archive failure releases resources and publishes ${cancelled ? "cancelled" : "failed"}`, async () => {
    let released = false;
    const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-archive-failure-")),
      runtime = active({
        role: "reviewer",
        cancelRequested: cancelled,
        process: {
          release: () => {
            released = true;
          },
          pid: 2_147_483_647,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        },
        runtimeSessionId: "runtime-archive-failure",
        dispatchOpId: "dispatch-op",
        binding: {
          actor: {
            principal: { kind: "human", id: "operator" },
            executor: { kind: "agent", id: "runtime-session:runtime-archive-failure" },
          },
          source: "local",
        },
        task: { taskId: "task-owner", executionId: "execution-owner", leaseVersion: 1 },
        schedule: null,
        cwd: rootDir,
        prompt: "archive this result",
        onExitCommand: null,
        reasoningEffort: null,
        fast: false,
        startedAt: "2026-09-03T00:00:00.000Z",
        stream: {
          ref: "runtime-stream:dispatch_0123456789abcdef01234567",
          appendAttemptOutcome: () => undefined,
          appendTerminalOutcome: () => undefined,
        } as never,
        buffer: "",
        durableOutputCount: 0,
        stdoutObserved: true,
        providerSessionId: "provider-session",
        resumeProviderSessionId: null,
        finalText: null,
        cancelBinding: null,
        cancelOpId: null,
      }),
      archiveError = new Error("archive publication failed"),
      errors: string[] = [],
      published: string[] = [],
      outcomeBodies: string[] = [],
      outcomes: Record<string, unknown>[] = [],
      originalError = console.error,
      context = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          repoId: "canonical",
          rootDir,
          now: () => "2026-09-03T00:01:00.000Z",
          stream: { publish: () => ({}) },
          remote: { archive: async () => Promise.reject(archiveError) },
        },
        resultMediaType: "text/markdown",
        runtimeResultText: () => "failed result",
        markProtocolError: () => undefined,
        publishRuntimeEvent: async (
          type: string,
          payload: Record<string, unknown> = {},
          _opId?: string,
          _binding?: unknown,
          body?: string,
        ) => {
          published.push(type);
          if (type === "runtime_session_outcome_observed") {
            outcomes.push(payload);
            outcomeBodies.push(String(body));
          }
          return {};
        },
        settleFallback: async () => undefined,
        requiredRuntimeProjection: () => {
          throw new Error("remote edge has no projection");
        },
      } as unknown as RuntimeSpawnerContext;
    console.error = (...values: unknown[]) => errors.push(values.map(String).join(" "));
    try {
      await publishExit(context, runtime, 1);
      assert.match(errors.join("\n"), /could not be archived: archive publication failed/u);
      assert.deepEqual(published, [
        "runtime_session_exited",
        ...(cancelled ? ["runtime_session_cancelled"] : []),
        "runtime_session_outcome_observed",
      ]);
      assert.equal(outcomes[0]?.outcome, cancelled ? "cancelled" : "failed");
      assert.equal(released, true);
      assert.equal(context.processes.size, 0);
      assert.equal(context.exiting.size, 0);
      assert.equal(outcomes[0]?.reasonCode, "runtime_archive_failed");
      const expectedBody = "failed result\n\nRuntime archive publication failed: archive publication failed";
      assert.deepEqual(outcomeBodies, [expectedBody]);
      assert.equal(
        outcomes[0]?.resultRef,
        `artifact:runtime-result/sha256/${createHash("sha256").update(expectedBody).digest("hex")}`,
        "the failed terminal resultRef must identify content that still contains the worker result",
      );
    } finally {
      console.error = originalError;
      removeTempRepository(rootDir);
    }
  });

test("terminal settlement leaves the outcome pending when fallback settlement fails", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-settlement-failure-")),
    runtime = active({
      process: {
        pid: 2_147_483_647,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
      },
      runtimeSessionId: "runtime-settlement-failure",
      dispatchOpId: "settlement-dispatch-op",
      binding: {
        actor: {
          principal: { kind: "human", id: "operator" },
          executor: { kind: "agent", id: "runtime-session:runtime-settlement-failure" },
        },
        source: "local",
      },
      task: null,
      schedule: null,
      cwd: rootDir,
      prompt: "settle this result",
      onExitCommand: null,
      reasoningEffort: null,
      fast: false,
      startedAt: "2026-09-03T00:00:00.000Z",
      stream: {
        ref: "runtime-stream:dispatch_0123456789abcdef01234567",
        appendAttemptOutcome: () => undefined,
        appendTerminalOutcome: () => undefined,
      } as never,
      buffer: "",
      durableOutputCount: 0,
      stdoutObserved: true,
      providerSessionId: "provider-session",
      resumeProviderSessionId: null,
      finalText: null,
      cancelBinding: null,
      cancelOpId: null,
    }),
    outcomeBodies: string[] = [],
    outcomes: Record<string, unknown>[] = [],
    context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => "2026-09-03T00:01:00.000Z",
        stream: { publish: () => ({}) },
        remote: { archive: async () => ({ outcome: "applied" }) },
      },
      resultMediaType: "text/markdown",
      runtimeResultText: () => "worker delivery",
      markProtocolError: () => undefined,
      publishRuntimeEvent: async (
        type: string,
        payload: Record<string, unknown> = {},
        _opId?: string,
        _binding?: unknown,
        body?: string,
      ) => {
        if (type === "runtime_session_outcome_observed") {
          outcomes.push(payload);
          outcomeBodies.push(String(body));
        }
        return {};
      },
      settleFallback: async () => {
        throw Object.assign(new Error("lease release failed"), { code: "runtime_lease_release_failed" });
      },
    } as unknown as RuntimeSpawnerContext;
  try {
    await assert.rejects(publishExit(context, runtime, 0), { code: "runtime_lease_release_failed" });
    assert.deepEqual(outcomes, [], "a refused settlement cannot publish a terminal outcome");
    assert.deepEqual(outcomeBodies, []);
    assert.equal(runtime.exitSettlement, undefined, "recovery can retry the unsettled attempt");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("stalled settlement waits until the aggregate confirms the process is alive", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-stalled-unknown-process-"));
  try {
    const runtime = tasklessSettlementRuntime(rootDir, "partial work"),
      context = {
        exiting: new Set<string>(),
        processes: new Map([[runtime.runtimeSessionId, runtime]]),
        input: {
          rootDir,
          now: () => "2026-10-24T00:05:01.000Z",
          remote: {
            readDispatchLifecycle: lifecycleReadFor([
              {
                runtimeSessionId: runtime.runtimeSessionId,
                dispatchId: runtime.dispatchId,
                instanceId: runtime.instanceId,
                process: "unknown",
              },
            ]),
          },
        },
      } as unknown as RuntimeSpawnerContext;

    await settleStalledRuntime(context, runtime);
    assert.equal(runtime.stalledAt, null);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a stalled dispatch settles through the process-tree path and never masks its failure", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-stalled-terminate-"));
  try {
    const termination: string[] = [],
      runtime = tasklessSettlementRuntime(rootDir, "partial work");
    Object.assign(runtime, {
      stalledAt: "2026-10-24T00:05:00.000Z",
      stallTimeoutMs: 30_000,
      process: {
        pid: 2_147_483_647,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => termination.push("group"),
        terminateTree: async () => {
          termination.push("tree");
          throw Object.assign(new Error("descendant 4002 survived SIGKILL"), { code: "runtime_cancel_failed" });
        },
      },
    });
    const context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => "2026-10-24T00:05:01.000Z",
        stream: { publish: () => ({}) },
        remote: {
          archive: async () => ({ outcome: "applied" }),
          readDispatchLifecycle: lifecycleReadFor([
            {
              runtimeSessionId: runtime.runtimeSessionId,
              dispatchId: runtime.dispatchId,
              instanceId: runtime.instanceId,
              process: "alive",
            },
          ]),
        },
      },
      resultMediaType: "text/markdown",
      runtimeResultText: () => "partial work",
      markProtocolError: () => undefined,
      publishRuntimeEvent: async () => ({}),
      publishExit: async () => {
        throw new Error("the stalled settlement must not publish an exit after termination failed");
      },
      settleFallback: async () => undefined,
    } as unknown as RuntimeSpawnerContext;

    await assert.rejects(
      settleStalledRuntime(context, runtime),
      /descendant 4002 survived SIGKILL/u,
      "the termination failure is the settlement's own failure, not a replaced success",
    );
    assert.deepEqual(termination, ["tree"], "one termination path runs; no second best-effort kill hides it");
    assert.equal(runtime.stalledAt, "2026-10-24T00:05:00.000Z", "the stall observation is still recorded");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("F13/F14: hung or failing steer receipt uplink during publishTerminalOutcome never blocks exited/cancelled/outcome publication", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-settlement-f14-"));
  try {
    const runtime = tasklessSettlementRuntime(rootDir, "worker result"),
      published: string[] = [];
    let releaseHungReceipt!: () => void;
    const hungReceiptGate = new Promise<void>((resolve) => {
      releaseHungReceipt = resolve;
    });
    runtime.cancelRequested = true;
    runtime.cancelOpId = "op-cancel-f14";
    recordPendingSteerReceipt(rootDir, runtime.dispatchId, "canonical", runtime.runtimeSessionId, {
      status: "applied",
      controlRequestId: "ctrl-f14-pending",
      requestOpId: "op-f14-pending",
      steerVersion: 1,
    });
    const context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => "2026-10-24T00:05:01.000Z",
        reclaimRuntimeTempDirectory: () => null,
        stream: { publish: () => ({}) },
        remote: { archive: async () => ({ outcome: "applied" }) },
      },
      resultMediaType: "text/markdown",
      runtimeResultText: () => "worker result",
      markProtocolError: () => undefined,
      publishRuntimeEvent: async (type: string) => {
        if (type === "runtime_session_liveness_changed") {
          await hungReceiptGate;
          throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        }
        published.push(type);
        return {};
      },
      settleFallback: async () => undefined,
    } as unknown as RuntimeSpawnerContext;

    let receiptReleased = false;
    await publishExit(context, runtime, null);
    assert.equal(
      receiptReleased,
      false,
      "publishExit must finish terminal settlement while the hung receipt gate is still unreleased",
    );

    assert.deepEqual(published, [
      "runtime_session_exited",
      "runtime_session_cancelled",
      "runtime_session_outcome_observed",
    ]);
    assert.equal(
      readAllPendingSteerReceipts(rootDir).length,
      1,
      "unacknowledged steer receipt must stay durable in pending index for asynchronous replay",
    );
    receiptReleased = true;
    releaseHungReceipt();
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    removeTempRepository(rootDir);
  }
});
