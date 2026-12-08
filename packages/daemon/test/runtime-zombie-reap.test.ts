// harness-test-tier: fast
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
  dispatchLifecycleView,
  previewDispatchLifecycleOutcome,
  reduceDispatchLifecycle,
  type DispatchLifecycleGroup,
  type DispatchLifecycleInput,
} from "@harness-anything/kernel";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { reduceRuntimeSession, type RuntimeSession } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { judgeRuntimeZombieReap } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { openRuntimeZombieReaper, reapLocalZombieSessions } from "../src/daemon-host/runtime-zombie-reaper.ts";
import type { RepoCell, RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";

const minute = 60_000;
const thresholds = { silentAfterMs: 2 * minute };
const now = Date.parse("2026-12-03T06:15:00.000Z");

test("flowing activity beyond the former 120-minute ceiling stays live, and a held local process is left to its owner", () => {
  assert.equal(
    judgeRuntimeZombieReap({
      nowMs: now,
      lastObservedAtMs: now - 121 * minute,
      liveOutputAtMs: now - 5_000,
      cancelRequestedAtMs: null,
      ...thresholds,
    }),
    null,
  );
  assert.equal(
    judgeRuntimeZombieReap({
      nowMs: now,
      lastObservedAtMs: now - 121 * minute,
      liveOutputAtMs: now - 121 * minute,
      locallyHeldLive: true,
      cancelRequestedAtMs: null,
      ...thresholds,
    }),
    null,
  );
});

test("a short silent interval is reaped without waiting for the former 120-minute ceiling", () => {
  assert.equal(
    judgeRuntimeZombieReap({
      nowMs: now,
      lastObservedAtMs: now - 3 * minute,
      cancelRequestedAtMs: null,
      ...thresholds,
    }),
    "watchdog_silent",
  );
  assert.equal(
    judgeRuntimeZombieReap({
      nowMs: now,
      lastObservedAtMs: now - 2 * minute + 1,
      cancelRequestedAtMs: null,
      ...thresholds,
    }),
    null,
  );
});

test("a fresh heartbeat is never a zombie, regardless of runtime age", () => {
  assert.equal(
    judgeRuntimeZombieReap({
      nowMs: now,
      lastObservedAtMs: now - 30_000,
      cancelRequestedAtMs: now - 30 * minute,
      ...thresholds,
    }),
    null,
  );
});

test("an unacknowledged cancel and an idle runtime use the same silence threshold", () => {
  assert.equal(
    judgeRuntimeZombieReap({
      nowMs: now,
      lastObservedAtMs: now - 20 * minute,
      cancelRequestedAtMs: now - 10 * minute,
      ...thresholds,
    }),
    "cancel_unacked",
  );
  assert.equal(
    judgeRuntimeZombieReap({
      nowMs: now,
      lastObservedAtMs: now - 3 * minute,
      cancelRequestedAtMs: null,
      ...thresholds,
    }),
    "watchdog_silent",
  );
  assert.equal(
    judgeRuntimeZombieReap({
      nowMs: now,
      lastObservedAtMs: now - 121 * minute,
      cancelRequestedAtMs: now - 10 * minute,
      ...thresholds,
    }),
    "cancel_unacked",
  );
});

test("the center can close an edge slot without claiming the process group stopped", () => {
  const prefix = runningEdge();
  const zombie = outcome("local", "cancel_unacked");
  const group = fold([...prefix, zombie]);
  const view = dispatchLifecycleView(group);
  assert.equal(view.attempt.phase, "closed");
  assert.equal(view.attempt.stopProof, "unproven");
  assert.equal(view.attempt.outcome, "cancelled");
  assert.equal(view.policy.capacity, "released");
  const preview = previewDispatchLifecycleOutcome(dispatchLifecycleView(fold(prefix)), zombie);
  assert.equal(preview.kind, "applied");
  if (preview.kind === "applied") assert.equal(preview.canSettle, true);
  const refused = reduceDispatchLifecycle(fold(prefix), outcome("local", "provider_exit"));
  assert.equal(refused.kind, "rejected");
  if (refused.kind === "rejected") assert.equal(refused.code, "dispatch_owner_fence_mismatch");
  const session = reduceRuntimeSession(liveSession(), zombie as never);
  assert.equal(session?.liveness, "unknown");
  assert.equal(session?.attachable, false);
  assert.equal(session?.outcome, "cancelled");
  const currentWatchdog = reduceRuntimeSession(liveSession(), outcome("local", "watchdog_silent") as never),
    previousWatchdog = reduceRuntimeSession(liveSession(), outcome("local", "watchdog_hard_limit") as never);
  assert.equal(currentWatchdog?.liveness, "unknown");
  assert.equal(previousWatchdog?.liveness, "unknown");
});

test("the local reaper cancels an owned stale session and skips a live or cloud session", async () => {
  const staleHost = cell(
    sessionRow("2026-12-03T02:13:00.000Z", "2026-12-03T04:34:00.000Z"),
    "2026-12-03T02:13:00.000Z",
  );
  const stale = await reapLocalZombieSessions(staleHost, binding, "2026-12-03T06:15:00.000Z");
  assert.deepEqual([...stale], ["runtime_7826aea6cacf6d7bdc311813"]);
  assert.deepEqual(staleHost.cancelled, ["runtime_7826aea6cacf6d7bdc311813"]);
  assert.equal(staleHost.actions.length, 0, "the reaper does not publish an unproven terminal outcome");
  const fresh = await reapLocalZombieSessions(
    cell(sessionRow("2026-12-03T06:14:30.000Z", "2026-12-03T04:34:00.000Z"), "2026-12-03T06:14:30.000Z"),
    binding,
    "2026-12-03T06:15:00.000Z",
  );
  assert.deepEqual([...fresh], []);
  const cloud = await reapLocalZombieSessions(
    cell(
      sessionRow("2026-12-03T02:13:00.000Z", "2026-12-03T04:34:00.000Z", { executionTarget: { provider: "cloud" } }),
      "2026-12-03T02:13:00.000Z",
    ),
    binding,
    "2026-12-03T06:15:00.000Z",
  );
  assert.deepEqual([...cloud], []);
});

test("a local reaper leaves a stale runtime owned by another node to that node", async () => {
  const host = cell(sessionRow("2026-12-03T02:13:00.000Z", null, {}, "node:agy-nest"), "2026-12-03T02:13:00.000Z");

  const reaped = await reapLocalZombieSessions(host, binding, "2026-12-03T06:15:00.000Z");

  assert.deepEqual([...reaped], []);
  assert.equal(host.actions.length, 0);
});

test("a silent but held local print runtime is retained, while an unheld silent slot is reclaimed", async () => {
  assert.equal(daemonRuntimePolicy.defaultValue.runtime.nativePrintTimeout, "0");
  const admittedAt = "2026-12-03T02:13:00.000Z",
    nowIso = "2026-12-03T06:15:00.000Z",
    host = cell(sessionRow(admittedAt, null), admittedAt),
    reaped = await reapLocalZombieSessions(host, binding, nowIso, () => ({
      processAlive: true,
      outputAtMs: Date.parse(nowIso) - 3 * minute,
    }));
  assert.deepEqual([...reaped], []);
  assert.equal(host.actions.length, 0);
  const silentAt = "2026-12-03T06:12:00.000Z",
    silentHost = cell(sessionRow(silentAt, null), silentAt),
    silent = await reapLocalZombieSessions(silentHost, binding, nowIso);
  assert.deepEqual([...silent], ["runtime_7826aea6cacf6d7bdc311813"]);
  assert.deepEqual(silentHost.cancelled, ["runtime_7826aea6cacf6d7bdc311813"]);
});

test("a pending lifecycle page is surfaced instead of being treated as an empty fleet", async () => {
  const host = cell(sessionRow("2026-12-03T02:13:00.000Z", null), "2026-12-03T02:13:00.000Z", "pending");
  await assert.rejects(reapLocalZombieSessions(host, binding, "2026-12-03T06:15:00.000Z"), {
    code: "projection_pending",
  });
});

test("the reaper scans on its interval and stops when closed", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    let scans = 0;
    const reaper = openRuntimeZombieReaper({
      intervalMs: 120_000,
      reap: async () => {
        scans += 1;
      },
    });
    mock.timers.tick(120_000);
    assert.equal(scans, 1);
    reaper.close();
    mock.timers.tick(120_000);
    assert.equal(scans, 1);
  } finally {
    mock.timers.reset();
  }
});

const binding = {
  actor: { principal: { personId: "operator" }, executor: null },
  source: "local" as const,
} as RepoCellBinding;

function runningEdge(): DispatchLifecycleInput[] {
  return [
    lifecycle(
      "runtime_dispatch_requested",
      "2026-12-03T02:13:00.000Z",
      1,
      { kind: "node", nodeId: "c5" },
      {
        dispatchId: "dispatch_29cfc9aa8bedb021f5a72afb",
        instanceId: "agy-kty",
        kindId: "codex",
      },
    ),
    lifecycle(
      "runtime_session_started",
      "2026-12-03T02:13:01.000Z",
      2,
      { kind: "node", nodeId: "c5" },
      {
        launchGeneration: 1,
      },
    ),
    lifecycle(
      "runtime_session_liveness_changed",
      "2026-12-03T04:34:00.000Z",
      3,
      { kind: "node", nodeId: "c5" },
      {
        liveness: "live",
        controlRequest: { action: "cancel" },
      },
    ),
  ];
}

function outcome(source: "local", reasonCode: string): DispatchLifecycleInput {
  return lifecycle("runtime_session_outcome_observed", "2026-12-03T06:15:00.000Z", 4, source, {
    outcome:
      reasonCode === "cancel_unacked" || reasonCode === "watchdog_silent" || reasonCode === "watchdog_hard_limit"
        ? "cancelled"
        : "failed",
    exitCode:
      reasonCode === "cancel_unacked" || reasonCode === "watchdog_silent" || reasonCode === "watchdog_hard_limit"
        ? null
        : 1,
    reasonCode,
    resultRef: "artifact:runtime-result/sha256/" + "a".repeat(64),
    result: null,
  });
}

function lifecycle(
  type: DispatchLifecycleInput["type"],
  occurredAt: string,
  workspaceRevision: number,
  source: DispatchLifecycleInput extends { source: infer Source } ? Source : never,
  payload: Record<string, unknown>,
): DispatchLifecycleInput {
  return {
    schema: "agent-runtime-event/v1",
    eventId: `evt-${workspaceRevision}`,
    workspaceRevision,
    opId: `op-${workspaceRevision}`,
    type,
    actor: { principal: { personId: "owner" }, executor: null },
    source,
    occurredAt,
    payload: { runtimeSessionId: "runtime_7826aea6cacf6d7bdc311813", ...payload },
  } as DispatchLifecycleInput;
}

function fold(events: readonly DispatchLifecycleInput[]): DispatchLifecycleGroup {
  let group: DispatchLifecycleGroup | null = null;
  for (const event of events) {
    const step = reduceDispatchLifecycle(group, event);
    assert.equal(step.kind, "applied", JSON.stringify(step));
    if (step.kind === "applied") group = step.group;
  }
  if (group === null) throw new Error("The fixture admitted nothing.");
  return group;
}

function liveSession(): RuntimeSession {
  return {
    runtimeSessionId: "runtime_7826aea6cacf6d7bdc311813",
    outcome: null,
    liveness: "live",
    attachable: true,
    exitCode: null,
    resultRef: null,
  } as RuntimeSession;
}

function sessionRow(
  admittedAt: string,
  cancelRequestedAt: string | null,
  extra: Record<string, unknown> = {},
  owner = "local",
) {
  return {
    attempt: {
      outcome: null,
      admittedAt,
      fence: { owner },
      ...(cancelRequestedAt === null ? {} : { cancelRequestedAt }),
      runtimeSessionId: "runtime_7826aea6cacf6d7bdc311813",
      dispatchId: "dispatch_29cfc9aa8bedb021f5a72afb",
      ...extra,
    },
  };
}

function cell(row: ReturnType<typeof sessionRow>, lastObservedAt: string, status: "ready" | "pending" = "ready") {
  const published: string[] = [],
    cancelled: string[] = [];
  const actions: Array<{ type: string; opId: string; payload: Record<string, unknown> }> = [];
  const host = {
    readDispatchLifecycle: async () => ({
      status,
      watermark: 1,
      sourceRevision: 1,
      rows: status === "ready" ? [row] : [],
      nextCursor: null,
    }),
    read: async () => ({ session: { activity: { lastObservedAt } } }),
    runtimeIngress: async (action: { type: string; opId: string; payload: { runtimeSessionId?: string } }) => {
      actions.push(action as { type: string; opId: string; payload: Record<string, unknown> });
      if (typeof action.payload.runtimeSessionId === "string") published.push(action.payload.runtimeSessionId);
      return { outcome: "applied" };
    },
    cancelRuntime: async (payload: { runtimeSessionId: string }) => {
      cancelled.push(payload.runtimeSessionId);
      return { detail: "cancelled" };
    },
    published,
    actions,
    cancelled,
  };
  return host as unknown as Pick<RepoCell, "read" | "readDispatchLifecycle" | "cancelRuntime"> & {
    published: string[];
    actions: Array<{ type: string; opId: string; payload: Record<string, unknown> }>;
    cancelled: string[];
  };
}
