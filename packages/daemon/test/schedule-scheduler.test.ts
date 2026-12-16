// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { DaemonRepoMode, ScheduleV1 } from "@harness-anything/kernel";
import { scheduleOrphanReapPolicy } from "@harness-anything/kernel";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { makeScheduleScheduler } from "../src/daemon-host/schedule-scheduler.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const actor = { principal: { personId: "schedule-scheduler-test" }, executor: null } as const;
const localBinding = () => ({ actor, source: "local" as const });

test("raw RepoCell schedule-list receipt is normalized and arms one Schedule", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    repo = fixtureRepo("receipt-evidence", "local", [schedule("e2e-probe")]),
    scheduler = makeScheduleScheduler({
      cells: new Map([[repo.repoId, repo.cell]]),
      localBinding,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  await scheduler.start();
  assert.equal(clock.liveTimers().length, 1);
  assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
  scheduler.close();
});

test("an invalid Schedule row does not prevent healthy occurrences from arming", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    healthy = schedule("healthy-probe"),
    repo = fixtureRepo("invalid-row", "local", [healthy]);
  repo.listReceipts.push({
    outcome: "applied",
    opId: "read:schedule-list:invalid-row",
    revision: 2,
    evidence: "schedule-list:2",
    schedules: [
      {
        scheduleId: "legacy-probe",
        state: "invalid",
        invalidReason: 'schedule is missing required field "mode".',
        definitionRevision: 1,
      },
      { ...healthy, definitionRevision: 2, nextRunAt: "2026-08-27T10:30:00.000Z" },
    ],
  });
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await scheduler.start();
  assert.equal(clock.liveTimers().length, 1);
  assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
  scheduler.close();
});

test("projection-pending Schedule reads retry silently and then arm", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    repo = fixtureRepo("projection-pending", "local", [schedule("e2e-probe")]),
    warnings: string[] = [],
    originalWarn = console.warn;
  repo.listReceipts.push({
    outcome: "op_rejected",
    opId: "read:schedule-list:projection-pending",
    code: "projection_pending",
    origin: "daemon",
    nextAction: "Entity projection is catching up (4096/41333); retry the read.",
    evidence: "rejection:projection_pending",
  });
  console.warn = (message?: unknown) => warnings.push(String(message));
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 1_000);
    clock.liveTimers()[0]!.callback();
    await scheduler.refresh();
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
    assert.deepEqual(warnings, []);
  } finally {
    console.warn = originalWarn;
    scheduler.close();
  }
});

test("authentication blocks stay quiet for a minute while a peer retries each second", async (t) => {
  for (const failure of ["binding", "receipt"] as const)
    await t.test(failure, async () => {
      const clock = fakeClock("2026-08-27T10:35:00.000Z"),
        repo = fixtureRepo("login-required", "local", [schedule("blocked")]),
        peer = fixtureRepo("catching-up", "local", []),
        warnings: string[] = [],
        originalWarn = console.warn,
        execute = repo.cell.run;
      let loggedIn = false,
        attempts = 0;
      repo.cell.run = async (...args) => {
        if (failure === "receipt" && args[0].kind === "schedule-missed" && !loggedIn)
          return {
            outcome: "op_rejected",
            code: "authentication_required",
            origin: "daemon",
            evidence: "rejection:authentication_required",
          } as Awaited<ReturnType<RepoCell["run"]>>;
        return execute(...args);
      };
      peer.cell.run = async () =>
        ({
          outcome: "op_rejected",
          code: "projection_pending",
          origin: "daemon",
          evidence: "rejection:projection_pending",
        }) as Awaited<ReturnType<RepoCell["run"]>>;
      console.warn = (message?: unknown) => warnings.push(String(message));
      const scheduler = makeScheduleScheduler({
        cells: new Map([
          [repo.repoId, repo.cell],
          [peer.repoId, peer.cell],
        ]),
        localBinding: (repoId, _rootDir, action) => {
          if (repoId === repo.repoId && action.kind === "schedule-missed") {
            attempts += 1;
            if (failure === "binding" && !loggedIn)
              throw Object.assign(new Error("The schedule creator must sign in on this device."), {
                code: "authentication_required",
              });
          }
          return localBinding();
        },
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
      });
      try {
        await scheduler.start();
        for (let second = 1; second < 60; second += 1) {
          assert.equal(clock.liveTimers()[0]!.delayMs, 1_000);
          clock.value = new Date(Date.parse("2026-08-27T10:35:00.000Z") + second * 1_000).toISOString();
          clock.liveTimers()[0]!.callback();
          await scheduler.refresh();
        }
        assert.equal(attempts, 1, "peer retries must not repeat the blocked binding read");
        assert.equal(warnings.length, 1, "zero repeated warning lines within a minute");
        clock.value = "2026-08-27T10:36:00.000Z";
        await scheduler.refresh();
        assert.equal(attempts, 2);
        assert.equal(warnings.length, 1, "the same block stays quiet after its retry");
        loggedIn = true;
        clock.value = "2026-08-27T10:37:00.000Z";
        await scheduler.refresh();
        assert.equal(repo.missed.length, 1);
        assert.equal(attempts, 3);
        // A later login loss is a new block and is reported again.
        loggedIn = false;
        clock.value = "2026-08-27T11:05:00.000Z";
        await scheduler.refresh();
        assert.equal(warnings.length, 2);
      } finally {
        console.warn = originalWarn;
        scheduler.close();
      }
    });
});

test("rejected Schedule reads report their code without parsing rejection evidence", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    repo = fixtureRepo("rejected", "local", []),
    warnings: string[] = [],
    originalWarn = console.warn;
  repo.listReceipts.push({
    outcome: "op_rejected",
    opId: "read:schedule-list:rejected",
    code: "repo_unavailable",
    origin: "daemon",
    nextAction: "Repair the repository data shape.",
    evidence: "rejection:repo_unavailable",
  });
  console.warn = (message?: unknown) => warnings.push(String(message));
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    assert.deepEqual(warnings, [
      "[schedule-scheduler] rejected refresh failed: Schedule list rejected: repo_unavailable.",
    ]);
    assert.equal(clock.liveTimers().length, 0);
  } finally {
    console.warn = originalWarn;
    scheduler.close();
  }
});

test("a Schedule rejection that latches its RepoCell is reported once as skipped", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    repo = fixtureRepo("latched", "local", []),
    warnings: string[] = [],
    originalWarn = console.warn;
  repo.listReceipts.push({
    outcome: "op_rejected",
    opId: "read:schedule-list:latched",
    code: "service_rejected",
    origin: "daemon",
    nextAction: "fact event payload is invalid",
    evidence: "rejection:service_rejected",
  });
  repo.latchOnRejection = true;
  console.warn = (message?: unknown) => warnings.push(String(message));
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    await scheduler.refresh();
    assert.deepEqual(warnings, ["[schedule-scheduler] latched skipped: Schedule list rejected: service_rejected."]);
    assert.equal(repo.actions.length, 1);
  } finally {
    console.warn = originalWarn;
    scheduler.close();
  }
});

test("unavailable RepoCells are outside scheduler refresh", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    repo = fixtureRepo("unavailable", "local", [schedule("never-read")]),
    scheduler = makeScheduleScheduler({
      cells: new Map([[repo.repoId, repo.cell]]),
      localBinding,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  repo.state = "unavailable";
  await scheduler.start();
  assert.deepEqual(repo.actions, []);
  assert.equal(clock.liveTimers().length, 0);
  scheduler.close();
});

test("one nearest timer launches different due Schedules concurrently", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    first = fixtureRepo("first", "local", [schedule("heartbeat-a")]),
    second = fixtureRepo("second", "local", [schedule("heartbeat-b")]),
    releases: Array<() => void> = [],
    started: string[] = [];
  for (const repo of [first, second])
    repo.onFire = async (scheduleId) => {
      started.push(scheduleId);
      await new Promise<void>((resolve) => releases.push(resolve));
    };
  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [first.repoId, first.cell],
      [second.repoId, second.cell],
    ]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await scheduler.start();
  assert.equal(clock.liveTimers().length, 1);
  assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);

  clock.value = "2026-08-27T10:30:00.000Z";
  clock.liveTimers()[0]!.callback();
  void scheduler.refresh();
  await waitUntil(() => started.length === 2);
  assert.deepEqual(started.sort(), ["heartbeat-a", "heartbeat-b"]);
  releases.forEach((release) => release());
  await scheduler.refresh();
  assert.equal(clock.liveTimers().length, 1);
  assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
  scheduler.close();
});

test("an unhealthy peer cannot starve an attached Schedule at its due time", async (t) => {
  for (const failure of ["missed-binding", "projection-pending"] as const)
    for (const wake of ["start", "tick"] as const)
      await t.test(`${failure}/${wake}`, async () => {
        const clock = fakeClock("2026-08-27T10:00:00.000Z"),
          healthy = fixtureRepo("healthy", "local", [schedule("heartbeat")]),
          peer = fixtureRepo("peer", "local", [schedule("blocked")]),
          execute = peer.cell.run,
          warnings: string[] = [],
          originalWarn = console.warn;
        let failing = wake === "start";
        peer.cell.run = async (...args) => {
          if (failing && failure === "projection-pending" && args[0].kind === "schedule-list")
            return {
              outcome: "op_rejected",
              code: "projection_pending",
              origin: "daemon",
              evidence: "rejection:projection_pending",
            } as Awaited<ReturnType<RepoCell["run"]>>;
          return execute(...args);
        };
        const scheduler = makeScheduleScheduler({
          cells: new Map([
            [peer.repoId, peer.cell],
            [healthy.repoId, healthy.cell],
          ]),
          localBinding: (repoId, _rootDir, action) => {
            if (failing && repoId === peer.repoId && action.kind === "schedule-missed")
              throw Object.assign(new Error("The schedule creator must sign in on this device."), {
                code: "authentication_required",
              });
            return localBinding();
          },
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
        });
        console.warn = (message?: unknown) => warnings.push(String(message));
        try {
          // Only the peer has a backlog; the healthy cursor is current at startup.
          if (wake === "start") {
            clock.value = "2026-08-27T10:35:00.000Z";
            await healthy.execute({
              kind: "schedule-missed",
              scheduleId: "heartbeat",
              from: "2026-08-27T10:30:00.000Z",
              to: "2026-08-27T10:30:00.000Z",
              count: 1,
              reason: "scheduler_unavailable",
            });
          }
          await scheduler.start();
          assert.equal(clock.liveTimers().length, 1);
          failing = true;
          clock.value = wake === "start" ? "2026-08-27T11:00:00.000Z" : "2026-08-27T10:35:00.000Z";
          clock.liveTimers()[0]!.callback();
          await scheduler.refresh();
          if (wake === "tick") {
            assert.deepEqual(healthy.fired, []);
            clock.value = "2026-08-27T11:00:00.000Z";
            clock.liveTimers()[0]!.callback();
            await scheduler.refresh();
          }
          // A retry refresh must arm the due tick even while the peer remains unhealthy.
          const due = clock.liveTimers();
          assert.equal(due.length, 1);
          if (healthy.fired.length === 0) {
            assert.equal(due[0]!.delayMs, 0);
            due[0]!.callback();
            await scheduler.refresh();
          }
          assert.deepEqual(healthy.fired, ["heartbeat"]);
          assert.equal(
            healthy.missed.some(({ to }) => to === "2026-08-27T11:00:00.000Z"),
            false,
          );
          assert.deepEqual(peer.fired, []);
          assert.equal(clock.liveTimers().length, 1);
          assert.equal(clock.liveTimers()[0]!.delayMs, failure === "missed-binding" ? 60_000 : 1_000);
          if (failure === "missed-binding") assert.ok(warnings.some((warning) => warning.includes("sign in")));
          failing = false;
          if (failure === "missed-binding") clock.value = "2026-08-27T11:01:00.000Z";
          await scheduler.refresh();
          assert.equal(clock.liveTimers()[0]!.delayMs, 0);
          clock.liveTimers()[0]!.callback();
          await scheduler.refresh();
          assert.deepEqual(peer.fired, ["blocked"]);
          assert.equal(clock.liveTimers()[0]!.delayMs, failure === "missed-binding" ? 29 * 60_000 : 30 * 60_000);
        } finally {
          scheduler.close();
          console.warn = originalWarn;
        }
      });
});

test("a long stop aggregates missed intervals and never catches them up", async () => {
  const clock = fakeClock("2026-08-27T12:10:00.000Z"),
    repo = fixtureRepo("missed", "local", [schedule("heartbeat")]),
    scheduler = makeScheduleScheduler({
      cells: new Map([[repo.repoId, repo.cell]]),
      localBinding,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  await scheduler.start();
  assert.deepEqual(repo.missed, [
    {
      scheduleId: "heartbeat",
      from: "2026-08-27T10:30:00.000Z",
      to: "2026-08-27T12:00:00.000Z",
      count: 4,
      reason: "scheduler_unavailable",
    },
  ]);
  assert.deepEqual(repo.fired, []);
  assert.equal(clock.liveTimers()[0]!.delayMs, 20 * 60_000);
  scheduler.close();
});

test("a cron Schedule arms at the next declared wall-clock occurrence", async () => {
  const clock = fakeClock("2026-08-27T18:00:00.000Z"),
    daily = schedule("daily-wall-clock");
  daily.spec = {
    ...daily.spec,
    trigger: { kind: "cron", expression: "30 2 * * *", timezone: "Asia/Taipei" },
  };
  daily.status.automaticEvaluatedThrough = "2026-08-26T18:30:00.000Z";
  const repo = fixtureRepo("cron-wall-clock", "local", [daily]),
    scheduler = makeScheduleScheduler({
      cells: new Map([[repo.repoId, repo.cell]]),
      localBinding,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  await scheduler.start();
  assert.deepEqual(repo.missed, []);
  assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
  scheduler.close();
});

test("an active Schedule records the next tick as single-flight missed", async () => {
  const clock = fakeClock("2026-08-27T10:30:00.000Z"),
    active = schedule("active");
  active.status.activeRun = {
    occurrenceId: "manual-active",
    kind: "manual",
    scheduledFor: "2026-08-27T10:20:00.000Z",
    claimedAt: "2026-08-27T10:20:00.000Z",
    nodeId: "local",
    claimFence: "claim-active",
    attemptIndex: 0,
    runtimeSessionId: "runtime-active",
  };
  const repo = fixtureRepo("single-flight", "local", [active]),
    scheduler = makeScheduleScheduler({
      cells: new Map([[repo.repoId, repo.cell]]),
      localBinding,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  await scheduler.start();
  assert.equal(repo.missed[0]?.reason, "single_flight");
  assert.equal(repo.missed[0]?.count, 1);
  assert.deepEqual(repo.fired, []);
  assert.equal(repo.actions.includes("schedule-settle"), false);
  assert.equal(active.status.activeRun?.claimFence, "claim-active");
  scheduler.close();
});

test("an active Schedule settles its terminal Runtime before admitting the next occurrence", async () => {
  const clock = fakeClock("2026-08-27T10:30:00.000Z"),
    active = schedule("terminal-runtime");
  active.status.activeRun = {
    occurrenceId: "terminal-occurrence",
    kind: "scheduled",
    scheduledFor: "2026-08-27T10:00:00.000Z",
    claimedAt: "2026-08-27T10:00:00.000Z",
    nodeId: "local",
    claimFence: "terminal-claim",
    attemptIndex: 0,
    dispatchId: "dispatch-terminal",
    runtimeSessionId: "runtime-terminal",
  };
  const repo = fixtureRepo("terminal-runtime", "local", [active]);
  repo.terminalRuntime = {
    ok: true,
    status: "ready",
    session: {
      runtimeSessionId: "runtime-terminal",
      activity: { lastObservedAt: "2026-08-27T10:29:00.000Z", outcome: "stopped" },
    },
    result: null,
    settlement: { outcome: "stopped", reason: "Runtime exited." },
  };
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await scheduler.start();
  assert.equal(clock.liveTimers()[0]!.delayMs, 0);
  clock.liveTimers()[0]!.callback();
  await scheduler.refresh();
  assert.ok(repo.actions.indexOf("schedule-settle") < repo.actions.indexOf("schedule-run-now"));
  assert.deepEqual(repo.missed, []);
  assert.deepEqual(repo.fired, ["terminal-runtime"]);
  assert.equal(active.status.activeRun, null);
  assert.equal(active.status.lastRun?.claimFence, "terminal-claim");
  assert.equal(active.status.lastRun?.outcome, "unknown");
  scheduler.close();
});

test("a builtin Schedule arms on its local node and never on a remote-edge mirror", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    builtin = builtinSchedule(),
    local = fixtureRepo("builtin-local", "local", [builtin]),
    edgeActions: string[] = [],
    edge = fixtureRepo("builtin-edge", "remote-edge", [builtin]);
  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [local.repoId, local.cell],
      [edge.repoId, edge.cell],
    ]),
    localBinding,
    remoteEdgeAction: async (_repoId, _rootDir, action) => {
      edgeActions.push(String(action.kind));
      return edge.execute(action);
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await scheduler.start();
  // One timer, armed by the local canonical cell only.
  assert.equal(clock.liveTimers().length, 1);
  assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
  assert.deepEqual(edgeActions, ["schedule-list"]);

  clock.value = "2026-08-27T10:30:00.000Z";
  clock.liveTimers()[0]!.callback();
  await scheduler.refresh();
  assert.deepEqual(local.fired, ["builtin-ledger-backup"]);
  assert.deepEqual(edge.fired, []);
  scheduler.close();
});

test("a remote-center claims only builtin occurrences while every remote-edge claims only agent ones", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    mirror = () => [builtinSchedule(), schedule("agent-schedule")],
    center = fixtureRepo("center", "remote-center", mirror()),
    edges = ["edge-one", "edge-two"].map((repoId) => fixtureRepo(repoId, "remote-edge", mirror())),
    edgeActions: string[] = [],
    scheduler = makeScheduleScheduler({
      cells: new Map([center, ...edges].map((repo) => [repo.repoId, repo.cell])),
      localBinding,
      remoteEdgeAction: async (repoId, _rootDir, action) => {
        edgeActions.push(`${repoId}:${String(action.kind)}`);
        return edges.find((edge) => edge.repoId === repoId)!.execute(action);
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  await scheduler.start();
  assert.deepEqual(center.actions, ["schedule-list"]);
  assert.deepEqual(edgeActions, ["edge-one:schedule-list", "edge-two:schedule-list"]);
  assert.equal(clock.liveTimers().length, 1);

  clock.value = "2026-08-27T10:30:00.000Z";
  clock.liveTimers()[0]!.callback();
  await scheduler.refresh();
  assert.deepEqual(center.fired, ["builtin-ledger-backup"]);
  assert.deepEqual(center.missed, []);
  for (const edge of edges) {
    assert.deepEqual(edge.fired, ["agent-schedule"], edge.repoId);
    assert.deepEqual(edge.missed, [], edge.repoId);
  }
  scheduler.close();
});

test("an assigned Schedule occurrence is evaluated only by its target edge", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    assigned = schedule("assigned-edge-schedule");
  assigned.assignedNodeId = "edge-two";
  const center = fixtureRepo("assigned-center", "remote-center", [assigned]),
    edgeOne = fixtureRepo("edge-one", "remote-edge", [assigned]),
    edgeTwo = fixtureRepo("edge-two", "remote-edge", [assigned]),
    remoteActions: string[] = [],
    runtimeEligibilityChecks: string[] = [],
    scheduler = makeScheduleScheduler({
      cells: new Map([
        [center.repoId, center.cell],
        [edgeOne.repoId, edgeOne.cell],
        [edgeTwo.repoId, edgeTwo.cell],
      ]),
      localBinding,
      nodeId: (repoId) => repoId,
      assignedNodeOnline: () => true,
      agentRuntimeEligible: (repoId) => {
        runtimeEligibilityChecks.push(repoId);
        return repoId !== center.repoId;
      },
      remoteEdgeAction: async (repoId, _rootDir, action) => {
        remoteActions.push(`${repoId}:${String(action.kind)}`);
        return (repoId === edgeOne.repoId ? edgeOne : edgeTwo).execute(action);
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

  await scheduler.start();
  assert.equal(clock.liveTimers().length, 1);
  assert.deepEqual(center.actions, ["schedule-list"]);
  assert.ok(!runtimeEligibilityChecks.includes(center.repoId), "the Center has no local schedule runtime");
  clock.value = "2026-08-27T10:30:00.000Z";
  clock.liveTimers()[0]!.callback();
  await waitUntil(() => edgeTwo.fired.length > 0);
  assert.deepEqual(edgeOne.fired, []);
  assert.deepEqual(edgeTwo.fired, [assigned.scheduleId]);
  assert.deepEqual(center.fired, []);
  assert.ok(remoteActions.includes("edge-two:schedule-run-now"));
  assert.ok(!remoteActions.includes("edge-one:schedule-run-now"));
  scheduler.close();
});

test("an edge refreshes schedules when a replica confirms a new assignment", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    assigned = schedule("assignment-arrives-on-edge");
  assigned.assignedNodeId = "edge-other";
  const edge = fixtureRepo("edge-one", "remote-edge", [assigned]),
    scheduler = makeScheduleScheduler({
      cells: new Map([[edge.repoId, edge.cell]]),
      localBinding,
      nodeId: (repoId) => repoId,
      remoteEdgeAction: async (_repoId, _rootDir, action) => edge.execute(action),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

  await scheduler.start();
  assert.equal(clock.liveTimers().length, 0, "an edge not assigned to this schedule has no occurrence timer");
  assigned.assignedNodeId = edge.repoId;
  await scheduler.refresh();
  assert.equal(clock.liveTimers().length, 1, "a confirmed assignment refresh arms the Edge occurrence");
  clock.value = "2026-08-27T10:30:00.000Z";
  clock.liveTimers()[0]!.callback();
  await waitUntil(() => edge.fired.length > 0);
  assert.deepEqual(edge.fired, [assigned.scheduleId]);
  scheduler.close();
});

test("a Center reports an offline assigned edge and leaves the occurrence unclaimed", async () => {
  const clock = fakeClock("2026-08-27T10:30:00.000Z"),
    assigned = schedule("offline-assigned-schedule");
  assigned.assignedNodeId = "edge-offline";
  let edgeOnline = false;
  const center = fixtureRepo("offline-assigned-center", "remote-center", [assigned]),
    warnings: string[] = [],
    originalWarn = console.warn,
    scheduler = makeScheduleScheduler({
      cells: new Map([[center.repoId, center.cell]]),
      localBinding,
      assignedNodeOnline: () => edgeOnline,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  console.warn = (message?: unknown) => warnings.push(String(message));
  try {
    await scheduler.start();
    assert.deepEqual(center.fired, []);
    assert.deepEqual(center.missed, []);
    assert.match(warnings[0] ?? "", /edge-offline.*schedule_assigned_node_unavailable/u);
    assert.ok(clock.liveTimers()[0]!.delayMs > 0, "an offline assignment must retry for edge recovery");
    edgeOnline = true;
    clock.liveTimers()[0]!.callback();
    await scheduler.refresh();
    assert.equal(clock.liveTimers().length, 0);
    assert.deepEqual(center.fired, []);
  } finally {
    console.warn = originalWarn;
    scheduler.close();
  }
});

test("a node without a compatible runtime yields an agent occurrence instead of failing it", async () => {
  const warnings: string[] = [],
    originalWarn = console.warn;
  console.warn = (message?: unknown) => warnings.push(String(message));
  try {
    for (const eligible of [false, true]) {
      const clock = fakeClock("2026-08-27T10:00:00.000Z"),
        repo = fixtureRepo(`runtime-${eligible}`, "local", [schedule("agent-schedule"), builtinSchedule()]),
        asked: string[] = [],
        scheduler = makeScheduleScheduler({
          cells: new Map([[repo.repoId, repo.cell]]),
          localBinding,
          agentRuntimeEligible: (_repoId, _rootDir, agentId) => {
            asked.push(agentId);
            return eligible;
          },
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
        });
      await scheduler.start();
      clock.value = "2026-08-27T10:30:00.000Z";
      for (const timer of clock.liveTimers()) timer.callback();
      await scheduler.refresh();
      assert.deepEqual(asked.slice(0, 1), ["codex"]);
      // The builtin occurrence is never gated; the agent one fires only on a capable node.
      assert.deepEqual(repo.fired, eligible ? ["agent-schedule", "builtin-ledger-backup"] : ["builtin-ledger-backup"]);
      assert.deepEqual(repo.missed, [], "a yielded occurrence is not settled as missed");
      scheduler.close();
    }
    assert.equal(warnings.filter((line) => line.includes("not claimed")).length, 1, "one skip line per outage");
  } finally {
    console.warn = originalWarn;
  }
});

test("a remote-center that wakes past the admission window records its builtin occurrence as missed", async () => {
  // A center handing over between daemon builds is down across 10:30 and back at 10:35: the
  // default one-minute window has closed, so the occurrence is recorded, never caught up.
  const clock = fakeClock("2026-08-27T10:35:00.000Z"),
    center = fixtureRepo("center-handover", "remote-center", [builtinSchedule(), schedule("agent-schedule")]),
    scheduler = makeScheduleScheduler({
      cells: new Map([[center.repoId, center.cell]]),
      localBinding,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  await scheduler.start();
  assert.deepEqual(
    center.missed.map(({ scheduleId, count, reason }) => ({ scheduleId, count, reason })),
    [{ scheduleId: "builtin-ledger-backup", count: 1, reason: "scheduler_unavailable" }],
  );
  assert.deepEqual(center.fired, []);
  assert.equal(clock.liveTimers()[0]!.delayMs, 25 * 60_000);
  scheduler.close();
});

test("a rejected missed settlement records its verdict per pass and never blocks the due batch", async (t) => {
  const rejection = "[schedule-scheduler] missed-rejection/heartbeat missed settlement rejected: authorization_denied.";
  for (const mode of ["local", "remote-edge"] as const)
    for (const wake of ["start", "tick"] as const)
      await t.test(`${mode}/${wake}`, async () => {
        const clock = fakeClock(wake === "start" ? "2026-08-27T10:35:00.000Z" : "2026-08-27T10:00:00.000Z"),
          heartbeat = schedule("heartbeat"),
          healthy = schedule("healthy");
        // healthy is already evaluated through its 10:10 anchor, so its next occurrence (10:40)
        // is a clean due wakeup in the same batch as heartbeat's rejected missed interval.
        healthy.spec = {
          ...healthy.spec,
          trigger: { kind: "interval", everyMs: 30 * 60_000, anchorAt: "2026-08-27T10:10:00.000Z" },
        };
        healthy.status.automaticEvaluatedThrough = "2026-08-27T10:10:00.000Z";
        const repo = fixtureRepo("missed-rejection", mode, [heartbeat, healthy]),
          warnings: string[] = [],
          attempts: Readonly<Record<string, unknown>>[] = [],
          originalWarn = console.warn;
        let reject = true;
        const execute = async (action: Readonly<Record<string, unknown>>) => {
          if (action.kind !== "schedule-missed") return repo.execute(action);
          attempts.push(action);
          if (!reject) return repo.execute(action);
          return {
            ...(mode === "remote-edge" ? { schema: "command-receipt/v2", command: "schedule-missed", ok: false } : {}),
            outcome: "op_rejected",
            code: "authorization_denied",
            origin: "daemon",
            evidence: "rejection:authorization_denied",
          };
        };
        repo.cell.run = execute as RepoCell["run"];
        const scheduler = makeScheduleScheduler({
          cells: new Map([[repo.repoId, repo.cell]]),
          localBinding,
          remoteEdgeAction: async (_repoId, _rootDir, action) => execute(action),
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
        });
        const settled = (attemptCount: number) =>
          waitUntil(() => attempts.length === attemptCount && clock.liveTimers().length === 1);
        console.warn = (message?: unknown) => warnings.push(String(message));
        try {
          await scheduler.start();
          if (wake === "start") {
            // One verdict per scheduler pass, no 1s retry timer: the due batch arms instead.
            assert.equal(attempts.length, 1);
            assert.deepEqual(warnings, [rejection]);
            assert.equal(clock.liveTimers()[0]!.delayMs, 5 * 60_000);
          } else {
            assert.equal(attempts.length, 0);
            assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
            clock.value = "2026-08-27T10:35:00.000Z";
            clock.liveTimers()[0]!.callback();
            // The tick pass records its verdict, then its trailing reconcile records one more
            // while re-arming; no retry timer is ever installed.
            await settled(2);
            assert.deepEqual(warnings, [rejection, rejection]);
            assert.equal(clock.liveTimers()[0]!.delayMs, 5 * 60_000);
            assert.deepEqual(repo.fired, []);
          }
          assert.equal(heartbeat.status.automaticEvaluatedThrough, "2026-08-27T10:00:00.000Z");
          assert.deepEqual(repo.missed, []);

          clock.value = "2026-08-27T10:40:00.000Z";
          clock.liveTimers()[0]!.callback();
          const firedAt = wake === "start" ? 3 : 4;
          await settled(firedAt);
          // The rejected verdict never freezes the due batch: healthy fires on time.
          assert.deepEqual(repo.fired, ["healthy"]);
          assert.equal(heartbeat.status.automaticEvaluatedThrough, "2026-08-27T10:00:00.000Z");
          assert.deepEqual(repo.missed, []);
          assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
          for (const attempt of attempts.slice(1)) assert.deepEqual(attempt, attempts[0]);

          reject = false;
          await scheduler.refresh();
          // The next evaluation settles the same interval: same idempotency key, cursor advances.
          assert.equal(attempts.length, firedAt + 1);
          assert.equal(heartbeat.status.automaticEvaluatedThrough, "2026-08-27T10:30:00.000Z");
          assert.equal(heartbeat.status.missedCount, 1);
          assert.deepEqual(repo.missed, [
            {
              scheduleId: "heartbeat",
              from: "2026-08-27T10:30:00.000Z",
              to: "2026-08-27T10:30:00.000Z",
              count: 1,
              reason: "scheduler_unavailable",
            },
          ]);
          assert.equal(clock.liveTimers()[0]!.delayMs, 20 * 60_000);
          assert.deepEqual(warnings, Array(wake === "start" ? 3 : 4).fill(rejection));
        } finally {
          console.warn = originalWarn;
          scheduler.close();
        }
      });
});

test("a remote-edge Schedule read that cannot reach the center retries on backoff and re-arms on recovery", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    edge = fixtureRepo("edge-unreachable", "remote-edge", [schedule("edge-schedule")]),
    warnings: string[] = [],
    originalWarn = console.warn,
    originalRandom = Math.random;
  let centerReachable = false,
    listCalls = 0;
  console.warn = (message?: unknown) => warnings.push(String(message));
  // Full jitter draws from [1, ceiling]; pinning the draw to the top reads the ceiling itself.
  Math.random = () => 0.999_999;
  const scheduler = makeScheduleScheduler({
    cells: new Map([[edge.repoId, edge.cell]]),
    localBinding,
    remoteEdgeAction: async (_repoId, _rootDir, action) => {
      listCalls += 1;
      if (!centerReachable)
        throw Object.assign(new Error("connect ECONNREFUSED 10.211.55.2:7444"), { code: "ECONNREFUSED" });
      return edge.execute(action);
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    const delays: number[] = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      assert.equal(clock.liveTimers().length, 1);
      delays.push(clock.liveTimers()[0]!.delayMs);
      clock.liveTimers()[0]!.callback();
      await waitUntil(() => clock.liveTimers().length === 1);
    }
    assert.deepEqual(delays, [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000]);
    assert.deepEqual(warnings, [
      "[schedule-scheduler] edge-unreachable refresh failed, retrying: connect ECONNREFUSED 10.211.55.2:7444",
    ]);

    centerReachable = true;
    const callsBeforeRecovery = listCalls;
    assert.equal(clock.liveTimers().length, 1);
    clock.liveTimers()[0]!.callback();
    await waitUntil(() => listCalls > callsBeforeRecovery && clock.liveTimers().length === 1);
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);

    // A later outage starts a fresh streak: it backs off from the floor and is reported once more.
    centerReachable = false;
    await scheduler.refresh();
    assert.equal(clock.liveTimers()[0]!.delayMs, 250);
    assert.equal(warnings.length, 2);
  } finally {
    console.warn = originalWarn;
    Math.random = originalRandom;
    scheduler.close();
  }
});

test("a local Schedule read failure installs no retry timer", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    repo = fixtureRepo("local-failure", "local", [schedule("local-schedule")]),
    originalWarn = console.warn;
  repo.cell.run = async () => {
    throw Object.assign(new Error("connect ECONNREFUSED 10.211.55.2:7444"), { code: "ECONNREFUSED" });
  };
  console.warn = () => {};
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    assert.equal(clock.liveTimers().length, 0);
  } finally {
    console.warn = originalWarn;
    scheduler.close();
  }
});

test("the repository admission window decides whether a late wake is claimed or recorded as missed", async (t) => {
  const lateWake = async (rootDir?: string) => {
    const clock = fakeClock("2026-08-27T10:35:00.000Z"),
      repo = fixtureRepo("late-wake", "local", [schedule("heartbeat")], rootDir),
      scheduler = makeScheduleScheduler({
        cells: new Map([[repo.repoId, repo.cell]]),
        localBinding,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
      });
    await scheduler.start();
    const armedDelayMs = clock.liveTimers()[0]!.delayMs;
    clock.liveTimers()[0]!.callback();
    await waitUntil(() => repo.fired.length > 0);
    scheduler.close();
    return { fired: repo.fired, missed: repo.missed.map(({ count, reason }) => ({ count, reason })), armedDelayMs };
  };
  const tenMinuteRoot = mkdtempSync(path.join(tmpdir(), "schedule-admission-window-"));
  t.after(() => removeTempRepository(tenMinuteRoot));
  mkdirSync(path.join(tenMinuteRoot, "harness"));
  writeFileSync(
    path.join(tenMinuteRoot, "harness", "harness.yaml"),
    "schema: harness-anything/v1\nsettings:\n  schedule:\n    admissionWindowMs: 600000\n",
  );

  // The 10:30 occurrence is five minutes old: inside a ten-minute window it fires at once.
  assert.deepEqual(await lateWake(tenMinuteRoot), { fired: ["heartbeat"], missed: [], armedDelayMs: 0 });
  // No authored settings document means the declared default (one minute): it is missed, not caught up.
  assert.deepEqual(await lateWake(), {
    fired: [],
    missed: [{ count: 1, reason: "scheduler_unavailable" }],
    armedDelayMs: 25 * 60_000,
  });
});

test("manual runs do not move automatic cadence and enabling skips the paused window", async () => {
  const clock = fakeClock("2026-08-27T10:15:00.000Z"),
    heartbeat = schedule("heartbeat");
  heartbeat.status.lastRun = {
    occurrenceId: "manual-run",
    scheduledFor: "2026-08-27T10:10:00.000Z",
    endedAt: "2026-08-27T10:11:00.000Z",
    outcome: "succeeded",
    nodeId: "local",
    claimFence: "manual-claim",
    attemptIndex: 0,
  };
  const repo = fixtureRepo("cadence", "local", [heartbeat]),
    scheduler = makeScheduleScheduler({
      cells: new Map([[repo.repoId, repo.cell]]),
      localBinding,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  await scheduler.start();
  assert.equal(clock.liveTimers()[0]!.delayMs, 15 * 60_000);

  heartbeat.state = "paused";
  await scheduler.refresh();
  assert.equal(clock.liveTimers().length, 0);
  heartbeat.state = "armed";
  heartbeat.updatedAt = "2026-08-27T12:00:00.000Z";
  clock.value = "2026-08-27T12:00:00.000Z";
  await scheduler.refresh();
  assert.deepEqual(repo.missed, []);
  assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);
  scheduler.close();
});

test("a deleted Schedule disappears from scheduler refreshes and is never fired", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    rows = [schedule("retired")],
    repo = fixtureRepo("deleted", "local", rows),
    scheduler = makeScheduleScheduler({
      cells: new Map([[repo.repoId, repo.cell]]),
      localBinding,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
  await scheduler.start();
  assert.equal(clock.liveTimers().length, 1);
  rows.splice(0, rows.length);
  await scheduler.refresh();
  assert.equal(clock.liveTimers().length, 0);
  clock.value = "2026-08-27T10:30:00.000Z";
  assert.deepEqual(repo.fired, []);
  scheduler.close();
});

function schedule(scheduleId: string): MutableSchedule {
  return createScheduleV1({
    scheduleId,
    name: scheduleId,
    mode: "detect",
    spec: {
      trigger: { kind: "interval", everyMs: 30 * 60_000, anchorAt: "2026-08-27T10:00:00.000Z" },
      target: { kind: "agent", agentId: "codex" },
      mission: `Run ${scheduleId}.`,
    },
    actor,
    occurredAt: "2026-08-27T10:00:00.000Z",
  }) as MutableSchedule;
}

function builtinSchedule(): MutableSchedule {
  return createScheduleV1({
    scheduleId: "builtin-ledger-backup",
    name: "Ledger backup",
    mode: "detect",
    spec: {
      trigger: { kind: "interval", everyMs: 30 * 60_000, anchorAt: "2026-08-27T10:00:00.000Z" },
      target: { kind: "builtin", builtinId: "ledger-backup" },
      mission: "System ledger backup.",
    },
    actor,
    occurredAt: "2026-08-27T10:00:00.000Z",
  }) as MutableSchedule;
}

type MutableSchedule = {
  -readonly [K in keyof ScheduleV1]: K extends "status" ? MutableRunView : ScheduleV1[K];
} & { assignedNodeId?: string };
type MutableRunView = {
  -readonly [K in keyof ScheduleV1["status"]]: ScheduleV1["status"][K];
};

function fixtureRepo(repoId: string, mode: DaemonRepoMode, schedules: MutableSchedule[], rootDir = `/tmp/${repoId}`) {
  const actions: string[] = [],
    fired: string[] = [],
    missed: Array<{
      scheduleId: string;
      from: string;
      to: string;
      count: number;
      reason: string;
    }> = [];
  const fixture = {
    repoId,
    actions,
    fired,
    missed,
    settledActions: [] as Array<Readonly<Record<string, unknown>>>,
    listReceipts: [] as Array<Readonly<Record<string, unknown>>>,
    latchOnRejection: false,
    state: "attached" as "attached" | "unavailable",
    liveBuiltinClaims: new Set<string>(),
    terminalRuntime: null as unknown,
    runtimeById: new Map<string, unknown>(),
    onFire: async (_scheduleId: string) => {},
    execute: async (action: Readonly<Record<string, unknown>>) => {
      actions.push(String(action.kind));
      if (action.kind === "schedule-list") {
        const queuedReceipt = fixture.listReceipts.shift();
        if (queuedReceipt) {
          if (fixture.latchOnRejection) fixture.state = "unavailable";
          return queuedReceipt;
        }
        const rows = schedules.map((value) => ({
          ...value,
          ...(value.assignedNodeId === undefined ? {} : { assignedNodeId: value.assignedNodeId }),
          definitionRevision: 1,
          nextRunAt: value.state === "armed" ? "2026-08-27T10:30:00.000Z" : null,
        }));
        return {
          outcome: "applied",
          opId: `read:schedule-list:${repoId}`,
          revision: 1,
          evidence: "schedule-list:1",
          schedules: rows,
          visibility: "center",
          proof: {
            committedRevision: 1,
            appliedCut: 1,
            durable: true,
            canonicalVisible: true,
            worktreeVisible: null,
          },
          summary: `${rows.length} schedule(s)`,
        };
      }
      const value = schedules.find(({ scheduleId }) => scheduleId === action.scheduleId);
      assert.ok(value);
      if (action.kind === "schedule-missed") {
        const row = {
          scheduleId: value.scheduleId,
          from: String(action.from),
          to: String(action.to),
          count: Number(action.count),
          reason: String(action.reason),
        };
        missed.push(row);
        value.status.automaticEvaluatedThrough = row.to;
        value.status.missedCount += row.count;
        value.status.lastMissedAt = row.to;
        value.status.lastMissedReason = row.reason as ScheduleV1["status"]["lastMissedReason"];
        return { outcome: "applied" };
      }
      if (action.kind === "schedule-settle") {
        const active = value.status.activeRun;
        assert.ok(active);
        assert.equal(action.claimFence, active.claimFence);
        fixture.settledActions.push({ ...action });
        value.status.activeRun = null;
        value.status.lastRun = {
          ...active,
          endedAt: String(action.endedAt),
          outcome: action.outcome as ScheduleV1["status"]["lastRun"] extends infer LastRun
            ? LastRun extends { outcome: infer Outcome }
              ? Outcome
              : never
            : never,
          ...(typeof action.detail === "string" ? { detail: action.detail } : {}),
        };
        return { outcome: "applied" };
      }
      assert.equal(action.kind, "schedule-run-now");
      const scheduledFor = String(action.scheduledFor);
      fired.push(value.scheduleId);
      value.status.automaticEvaluatedThrough = scheduledFor;
      await fixture.onFire(value.scheduleId);
      return { outcome: "applied" };
    },
  };
  const cell = {
    scheduleOccurrenceSettlementOwner: async () => "runtime-attempt",
    hasBuiltinExecutor: async (fence: string) => fixture.liveBuiltinClaims.has(fence),
    status: () => ({
      repoId,
      rootDir,
      mode,
      state: fixture.state,
      generation: 1,
      queueDepth: 0,
      lastError: null,
      causeClass: null,
      recoveryMs: 0,
    }),
    run: fixture.execute,
    read: async (method: string, payload: Readonly<Record<string, unknown>>) => {
      assert.equal(method, "repo.agentRuntime.sessions.read");
      return (
        fixture.runtimeById.get(String(payload.runtimeSessionId)) ??
        fixture.terminalRuntime ?? {
          ok: true,
          status: "ready",
          session: {
            runtimeSessionId: payload.runtimeSessionId,
            activity: { lastObservedAt: "2026-08-27T10:30:00.000Z", outcome: null },
          },
          result: null,
          settlement: null,
        }
      );
    },
  } as unknown as RepoCell;
  return Object.assign(fixture, { cell });
}

function fakeClock(initial: string) {
  type FakeTimer = {
    callback: () => void;
    delayMs: number;
    cleared: boolean;
    unref: () => void;
  };
  const timers: FakeTimer[] = [];
  const clock = {
    value: initial,
    now: () => clock.value,
    setTimer: (callback: () => void, delayMs: number) => {
      const timer: FakeTimer = {
        callback: () => {
          timer.cleared = true;
          callback();
        },
        delayMs,
        cleared: false,
        unref: () => {},
      };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      (handle as unknown as FakeTimer).cleared = true;
    },
    liveTimers: () => timers.filter(({ cleared }) => !cleared),
  };
  return clock;
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempts = 0; attempts < 20 && !predicate(); attempts += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
}

test("reconciliation preserves a live builtin and recovers only an executor absent after restart", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    builtin = schedule("legacy-unregistered-builtin");
  builtin.spec.target = { kind: "builtin", builtinId: "retired-test-builtin" };
  builtin.status.activeRun = {
    occurrenceId: "interrupted",
    kind: "manual",
    scheduledFor: clock.now(),
    claimedAt: clock.now(),
    nodeId: "local",
    claimFence: "claim-interrupted",
    attemptIndex: 0,
  };
  const repo = fixtureRepo("recover-builtin", "local", [builtin]);
  repo.liveBuiltinClaims.add("claim-interrupted");
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await scheduler.start();
  assert.equal(repo.actions.includes("schedule-settle"), false);
  repo.liveBuiltinClaims.clear();
  await scheduler.refresh();
  assert.equal(repo.actions.filter((kind) => kind === "schedule-settle").length, 1);
  assert.equal(builtin.status.activeRun, null);
  assert.equal(builtin.status.lastRun!.outcome, "unknown");
  await scheduler.refresh();
  assert.equal(repo.actions.filter((kind) => kind === "schedule-settle").length, 1);
  scheduler.close();
});

test("rejected builtin recovery settlement does not retry on a 30s timer until explicit refresh", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    builtin = schedule("builtin-ledger-backup");
  builtin.spec.target = { kind: "builtin", builtinId: "ledger-backup" };
  builtin.status.activeRun = {
    occurrenceId: "orphan-occurrence",
    kind: "scheduled",
    scheduledFor: "2026-08-26T03:17:00.000Z",
    claimedAt: "2026-08-26T03:17:00.250Z",
    nodeId: "local",
    claimFence: "claim-orphan",
    attemptIndex: 0,
  };
  const repo = fixtureRepo("rejected-builtin-recovery", "local", [builtin]);
  let allowSettle = false;
  const originalRun = repo.cell.run;
  repo.cell.run = async (action, binding, signal) => {
    if (action.kind === "schedule-settle" && !allowSettle) {
      repo.actions.push("schedule-settle");
      return {
        outcome: "op_rejected",
        opId: "op:rejected-settle",
        code: "authentication_required",
        origin: "daemon",
        evidence: "rejection:authentication_required",
      } as Awaited<ReturnType<RepoCell["run"]>>;
    }
    return originalRun(action, binding, signal);
  };
  const warnings: string[] = [],
    originalWarn = console.warn;
  console.warn = (message?: unknown) => warnings.push(String(message));
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    assert.equal(repo.actions.filter((kind) => kind === "schedule-settle").length, 1);
    assert.equal(
      clock.liveTimers().length,
      0,
      "rejected builtin recovery must not arm a 30s retry loop that repeatedly wakes a hibernated writer",
    );
    assert.equal(warnings.length, 1);

    // Explicit refresh (e.g. after sign-in) clears the rejection latch and completes recovery.
    allowSettle = true;
    await scheduler.refresh(repo.repoId);
    assert.equal(repo.actions.filter((kind) => kind === "schedule-settle").length, 2);
    assert.equal(builtin.status.activeRun, null);
    assert.equal(builtin.status.lastRun!.outcome, "unknown");
  } finally {
    console.warn = originalWarn;
    scheduler.close();
  }
});

test("orphan reaper protects online nodes and young offline claims, then reaps offline claims at grace expiry", async () => {
  const { offlineNodeGraceMs } = scheduleOrphanReapPolicy.defaultValue,
    claimedAt = "2026-12-06T18:00:00.000Z",
    lastObservedAt = "2026-12-06T18:02:00.000Z",
    clock = fakeClock("2026-12-06T18:05:00.000Z"),
    stuck = schedule("lab-nightly-smoke");
  stuck.status.automaticEvaluatedThrough = "2026-12-06T18:00:00.000Z";
  stuck.status.activeRun = {
    occurrenceId: "occurrence_stuck_1",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "edge-node-41bf",
    claimFence: "claim_stuck_1",
    attemptIndex: 0,
    dispatchId: "dispatch_stuck_1",
    runtimeSessionId: "runtime_stuck_1",
  };
  let edgeOnline = true;
  const center = fixtureRepo("orphan-center", "remote-center", [stuck]);
  center.terminalRuntime = {
    ok: true,
    status: "ready",
    session: {
      runtimeSessionId: "runtime_stuck_1",
      activity: { lastObservedAt, outcome: null },
    },
    result: null,
    settlement: null,
  };
  const scheduler = makeScheduleScheduler({
    cells: new Map([[center.repoId, center.cell]]),
    localBinding,
    assignedNodeOnline: () => edgeOnline,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    // 1. Negative control: online node well past offlineNodeGraceMs MUST NOT be reaped.
    clock.value = new Date(Date.parse(lastObservedAt) + offlineNodeGraceMs * 3).toISOString();
    await scheduler.start();
    assert.equal(center.settledActions.length, 0);
    assert.equal(stuck.status.activeRun?.claimFence, "claim_stuck_1");

    // 2. Negative control: offline node younger than offlineNodeGraceMs MUST NOT be reaped yet;
    //    instead the scheduler arms its wakeup timer for exact expiry.
    edgeOnline = false;
    clock.value = new Date(Date.parse(lastObservedAt) + offlineNodeGraceMs - 60_000).toISOString();
    await scheduler.refresh(center.repoId);
    assert.equal(center.settledActions.length, 0);
    assert.equal(stuck.status.activeRun?.claimFence, "claim_stuck_1");
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 60_000);

    // 3. Positive control: when the wakeup timer fires at grace expiry, center reaps with force=true.
    clock.value = new Date(Date.parse(lastObservedAt) + offlineNodeGraceMs).toISOString();
    clock.liveTimers()[0]!.callback();
    await waitUntil(() => center.settledActions.length === 1);
    assert.equal(stuck.status.activeRun, null);
    assert.equal(stuck.status.lastRun?.outcome, "unknown");
    assert.equal(stuck.status.lastRun?.claimFence, "claim_stuck_1");
    assert.equal(center.settledActions[0]?.force, true);
    assert.equal(center.settledActions[0]?.idempotencyKey, "orphan-reap:claim_stuck_1");
    assert.match(String(center.settledActions[0]?.detail ?? ""), /edge-node-41bf/u);
  } finally {
    await scheduler.close();
  }
});

test("center orphan-reaps settled offline remote runtimes as unknown with orphan-reap key and preserves local/edge terminal settlement", async () => {
  const { offlineNodeGraceMs, unlinkedClaimGraceMs } = scheduleOrphanReapPolicy.defaultValue,
    claimedAt = "2026-12-06T18:00:00.000Z",
    lastObservedAt = "2026-12-06T18:05:00.000Z",
    // Past unlinkedClaimGraceMs (5m) from claimedAt, but well below offlineNodeGraceMs (15m) from lastObservedAt.
    observedAt = new Date(Date.parse(claimedAt) + unlinkedClaimGraceMs + 60_000).toISOString(),
    clock = fakeClock(observedAt),
    settledEdgeRun = schedule("settled-edge-run"),
    settledNoReasonEdgeRun = schedule("settled-no-reason-edge-run"),
    onlineSettledEdgeRun = schedule("online-settled-edge-run"),
    localSettledRun = schedule("local-settled-run"),
    unlinkedEdgeRun = schedule("unlinked-edge-run"),
    edgeOwnSettled = schedule("edge-own-settled"),
    edgeMirror = schedule("remote-edge-no-reap");
  assert.ok(Date.parse(observedAt) - Date.parse(lastObservedAt) < offlineNodeGraceMs);
  settledEdgeRun.status.activeRun = {
    occurrenceId: "occurrence_terminal_edge",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "edge-disconnected",
    claimFence: "claim_terminal_edge",
    attemptIndex: 0,
    dispatchId: "dispatch_terminal_edge",
    runtimeSessionId: "runtime_terminal_edge",
  };
  settledNoReasonEdgeRun.status.activeRun = {
    occurrenceId: "occurrence_terminal_no_reason",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "edge-disconnected",
    claimFence: "claim_terminal_no_reason",
    attemptIndex: 0,
    dispatchId: "dispatch_terminal_no_reason",
    runtimeSessionId: "runtime_terminal_no_reason",
  };
  onlineSettledEdgeRun.status.activeRun = {
    occurrenceId: "occurrence_online_edge",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "edge-online",
    claimFence: "claim_online_edge",
    attemptIndex: 0,
    dispatchId: "dispatch_online_edge",
    runtimeSessionId: "runtime_online_edge",
  };
  localSettledRun.status.activeRun = {
    occurrenceId: "occurrence_local_settled",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "local",
    claimFence: "claim_local_settled",
    attemptIndex: 0,
    dispatchId: "dispatch_local_settled",
    runtimeSessionId: "runtime_local_settled",
  };
  unlinkedEdgeRun.status.activeRun = {
    occurrenceId: "occurrence_unlinked_edge",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "edge-disconnected",
    claimFence: "claim_unlinked_edge",
    attemptIndex: 0,
  };
  edgeOwnSettled.status.activeRun = {
    occurrenceId: "occurrence_edge_own",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "edge-self",
    claimFence: "claim_edge_own",
    attemptIndex: 0,
    dispatchId: "dispatch_edge_own",
    runtimeSessionId: "runtime_edge_own",
  };
  edgeMirror.status.activeRun = {
    occurrenceId: "occurrence_edge_mirror",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "other-offline-edge",
    claimFence: "claim_edge_mirror",
    attemptIndex: 0,
  };
  const center = fixtureRepo("center-terminal-and-unlinked", "remote-center", [
    settledEdgeRun,
    settledNoReasonEdgeRun,
    onlineSettledEdgeRun,
    localSettledRun,
    unlinkedEdgeRun,
  ]);
  center.runtimeById.set("runtime_terminal_edge", {
    ok: true,
    status: "ready",
    session: {
      runtimeSessionId: "runtime_terminal_edge",
      activity: { lastObservedAt, outcome: "succeeded" },
    },
    result: { text: "All good\nHARNESS-OUTCOME: succeeded" },
    settlement: { outcome: "succeeded", reason: "Completed before disconnect." },
  });
  center.runtimeById.set("runtime_terminal_no_reason", {
    ok: true,
    status: "ready",
    session: {
      runtimeSessionId: "runtime_terminal_no_reason",
      activity: { lastObservedAt, outcome: "succeeded" },
    },
    result: { text: "All good\nHARNESS-OUTCOME: succeeded" },
    settlement: { outcome: "succeeded", reason: null },
  });
  center.runtimeById.set("runtime_online_edge", {
    ok: true,
    status: "ready",
    session: {
      runtimeSessionId: "runtime_online_edge",
      activity: { lastObservedAt, outcome: "succeeded" },
    },
    result: { text: "All good\nHARNESS-OUTCOME: succeeded" },
    settlement: { outcome: "succeeded", reason: "Still online." },
  });
  center.runtimeById.set("runtime_local_settled", {
    ok: true,
    status: "ready",
    session: {
      runtimeSessionId: "runtime_local_settled",
      activity: { lastObservedAt, outcome: "succeeded" },
    },
    result: { text: "All good\nHARNESS-OUTCOME: succeeded" },
    settlement: { outcome: "succeeded", reason: "Local done." },
  });
  const remoteEdge = fixtureRepo("edge-no-reap", "remote-edge", [edgeOwnSettled, edgeMirror]);
  remoteEdge.runtimeById.set("runtime_edge_own", {
    ok: true,
    status: "ready",
    session: {
      runtimeSessionId: "runtime_edge_own",
      activity: { lastObservedAt, outcome: "succeeded" },
    },
    result: { text: "Edge done\nHARNESS-OUTCOME: succeeded" },
    settlement: { outcome: "succeeded", reason: "Edge finished." },
  });
  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [center.repoId, center.cell],
      [remoteEdge.repoId, remoteEdge.cell],
    ]),
    localBinding,
    remoteEdgeAction: async (_repoId, _rootDir, action) =>
      action.kind === "runtime-session-read"
        ? ((remoteEdge.runtimeById.get(String(action.runtimeSessionId)) as Readonly<Record<string, unknown>>) ?? {
            ok: true,
            status: "ready",
            session: {
              runtimeSessionId: action.runtimeSessionId,
              activity: { lastObservedAt, outcome: null },
            },
            result: null,
            settlement: null,
          })
        : remoteEdge.execute(action),
    assignedNodeOnline: (_repoId, nodeId) => nodeId === "edge-online",
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    const centerActionBySchedule = new Map(
      center.settledActions.map((action) => [String(action.scheduleId), action] as const),
    );
    // 1. Settled offline remote runtime (with reason): center immediately orphan-reaps as unknown.
    assert.equal(settledEdgeRun.status.activeRun, null);
    assert.equal(settledEdgeRun.status.lastRun?.outcome, "unknown");
    assert.equal(centerActionBySchedule.get("settled-edge-run")?.force, true);
    assert.equal(centerActionBySchedule.get("settled-edge-run")?.idempotencyKey, "orphan-reap:claim_terminal_edge");
    assert.match(String(centerActionBySchedule.get("settled-edge-run")?.detail ?? ""), /edge-disconnected/u);
    assert.match(String(centerActionBySchedule.get("settled-edge-run")?.detail ?? ""), /runtime_terminal_edge/u);
    assert.match(
      String(centerActionBySchedule.get("settled-edge-run")?.detail ?? ""),
      /Completed before disconnect\./u,
    );

    // 2. Settled offline remote runtime (missing reason): still records unknown, orphan-reap key, and diagnostic detail.
    assert.equal(settledNoReasonEdgeRun.status.activeRun, null);
    assert.equal(settledNoReasonEdgeRun.status.lastRun?.outcome, "unknown");
    assert.equal(centerActionBySchedule.get("settled-no-reason-edge-run")?.force, true);
    assert.equal(
      centerActionBySchedule.get("settled-no-reason-edge-run")?.idempotencyKey,
      "orphan-reap:claim_terminal_no_reason",
    );
    const noReasonDetail = String(centerActionBySchedule.get("settled-no-reason-edge-run")?.detail ?? "");
    assert.match(noReasonDetail, /edge-disconnected/u);
    assert.match(noReasonDetail, /runtime_terminal_no_reason/u);
    assert.match(noReasonDetail, /succeeded/u);
    assert.doesNotMatch(noReasonDetail, /\b(?:null|undefined)\b/u);

    // 3. Negative control: online remote node with settled runtime is NOT reaped by center.
    assert.equal(onlineSettledEdgeRun.status.activeRun?.claimFence, "claim_online_edge");
    assert.equal(centerActionBySchedule.has("online-settled-edge-run"), false);

    // 4. Local terminal settlement keeps normal non-forced runtime outcome & idempotencyKey.
    assert.equal(localSettledRun.status.activeRun, null);
    assert.equal(localSettledRun.status.lastRun?.outcome, "succeeded");
    assert.equal(centerActionBySchedule.get("local-settled-run")?.force, undefined);
    assert.equal(
      centerActionBySchedule.get("local-settled-run")?.idempotencyKey,
      "runtime_local_settled:schedule-terminal-recovery",
    );
    assert.equal(centerActionBySchedule.get("local-settled-run")?.detail, "Local done.");

    // 5. Unlinked offline remote claim reaps with force=true and orphan-reap key.
    assert.equal(unlinkedEdgeRun.status.activeRun, null);
    assert.equal(unlinkedEdgeRun.status.lastRun?.outcome, "unknown");
    assert.equal(centerActionBySchedule.get("unlinked-edge-run")?.force, true);
    assert.equal(centerActionBySchedule.get("unlinked-edge-run")?.idempotencyKey, "orphan-reap:claim_unlinked_edge");

    // 6. Batch refresh performs a single schedule-list re-read after settling all 4 center schedules.
    assert.equal(center.settledActions.length, 4);
    assert.equal(center.actions.filter((kind) => kind === "schedule-list").length, 2);

    // 7. Normal remote-edge terminal settlement keeps succeeded outcome without force, while never auto-reaping others.
    assert.equal(edgeOwnSettled.status.activeRun, null);
    assert.equal(edgeOwnSettled.status.lastRun?.outcome, "succeeded");
    assert.equal(remoteEdge.settledActions.length, 1);
    assert.equal(remoteEdge.settledActions[0]?.force, undefined);
    assert.equal(remoteEdge.settledActions[0]?.idempotencyKey, "runtime_edge_own:schedule-terminal-recovery");
    assert.equal(remoteEdge.settledActions[0]?.detail, "Edge finished.");
    assert.equal(edgeMirror.status.activeRun?.claimFence, "claim_edge_mirror");
  } finally {
    await scheduler.close();
  }
});

test("reaping a local unlinked claim releases single_flight so the next due occurrence claims and runs", async () => {
  const { unlinkedClaimGraceMs } = scheduleOrphanReapPolicy.defaultValue,
    claimedAt = "2026-08-27T10:00:00.000Z",
    clock = fakeClock("2026-08-27T10:30:00.000Z"),
    localStuck = schedule("local-unlinked");
  localStuck.status.automaticEvaluatedThrough = "2026-08-27T10:00:00.000Z";
  localStuck.status.activeRun = {
    occurrenceId: "occurrence_local_unlinked",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "local",
    claimFence: "claim_local_unlinked",
    attemptIndex: 0,
  };
  assert.ok(Date.parse(clock.now()) - Date.parse(claimedAt) >= unlinkedClaimGraceMs);
  const local = fixtureRepo("local-unlinked-reap", "local", [localStuck]);
  const scheduler = makeScheduleScheduler({
    cells: new Map([[local.repoId, local.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    assert.equal(local.settledActions.length, 1);
    assert.equal(local.settledActions[0]?.idempotencyKey, "orphan-reap:claim_local_unlinked");
    assert.equal(localStuck.status.activeRun, null);
    assert.equal(localStuck.status.lastRun?.outcome, "unknown");
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 0);
    clock.liveTimers()[0]!.callback();
    await waitUntil(() => local.fired.length === 1);
    assert.deepEqual(local.fired, ["local-unlinked"]);
    assert.deepEqual(local.missed, []);
  } finally {
    await scheduler.close();
  }
});

test("unregistered/retired builtin schedules never arm timers, record missed, or wake the writer while registered builtins still run", async () => {
  const clock = fakeClock("2026-08-27T10:05:00.000Z"),
    retired = createScheduleV1({
      scheduleId: "builtin-ci-observe",
      name: "Retired CI observe",
      mode: "detect",
      spec: {
        trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-08-27T10:00:00.000Z" },
        target: { kind: "builtin", builtinId: "ci-observe" },
        mission: "Retired builtin.",
      },
      actor,
      occurredAt: "2026-08-27T10:00:00.000Z",
    }) as MutableSchedule,
    protoTarget = createScheduleV1({
      scheduleId: "builtin-proto-probe",
      name: "Prototype key probe",
      mode: "detect",
      spec: {
        trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-08-27T10:00:00.000Z" },
        target: { kind: "builtin", builtinId: "constructor" },
        mission: "Prototype key must not match builtinExecutors.",
      },
      actor,
      occurredAt: "2026-08-27T10:00:00.000Z",
    }) as MutableSchedule,
    registered = builtinSchedule(),
    retiredRepo = fixtureRepo("fleet-clean", "local", [retired, protoTarget]),
    healthyRepo = fixtureRepo("canonical", "local", [registered]),
    warnings: string[] = [],
    originalWarn = console.warn;
  let hasBuiltinExecutorCalls = 0;
  const origCheck = retiredRepo.cell.hasBuiltinExecutor;
  retiredRepo.cell.hasBuiltinExecutor = async (claimFence) => {
    hasBuiltinExecutorCalls += 1;
    return origCheck(claimFence);
  };
  console.warn = (message?: unknown) => warnings.push(String(message));
  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [retiredRepo.repoId, retiredRepo.cell],
      [healthyRepo.repoId, healthyRepo.cell],
    ]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    // Retired/unregistered builtins must not arm a 60s timer, write schedule-missed, fire schedule-run-now,
    // or probe hasBuiltinExecutor. Only the registered ledger-backup (10:30, 25m away) arms a timer.
    assert.deepEqual(retiredRepo.fired, []);
    assert.deepEqual(retiredRepo.missed, []);
    assert.deepEqual(retiredRepo.actions, ["schedule-list"]);
    assert.equal(hasBuiltinExecutorCalls, 0);
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 25 * 60_000);
    assert.equal(
      warnings.filter((line) => line.includes("fleet-clean:builtin-ci-observe") && line.includes("ci-observe")).length,
      1,
      "unregistered builtin warns once",
    );

    // Repeated refreshes across 60s boundaries emit zero additional warnings and zero write actions.
    clock.value = "2026-08-27T10:06:00.000Z";
    await scheduler.refresh("fleet-clean");
    clock.value = "2026-08-27T10:07:00.000Z";
    await scheduler.refresh("fleet-clean");
    assert.deepEqual(retiredRepo.fired, []);
    assert.deepEqual(retiredRepo.missed, []);
    assert.equal(
      retiredRepo.actions.filter((kind) => kind !== "schedule-list").length,
      0,
      "unregistered builtins must never trigger writer actions",
    );
    assert.equal(hasBuiltinExecutorCalls, 0);
    assert.equal(
      warnings.filter((line) => line.includes("fleet-clean:builtin-ci-observe")).length,
      1,
      "warning must not repeat on subsequent refreshes",
    );

    // When the sibling repo's registered ledger-backup ticks at 10:30, it fires normally AND
    // fleet-clean is NOT re-listed (hasCachedDueOrMissed ignores unregistered builtins).
    const retiredListCallsBeforeTick = retiredRepo.actions.length;
    clock.value = "2026-08-27T10:30:00.000Z";
    clock.liveTimers()[0]!.callback();
    await waitUntil(() => healthyRepo.fired.length === 1);
    assert.deepEqual(healthyRepo.fired, ["builtin-ledger-backup"]);
    assert.deepEqual(retiredRepo.fired, []);
    assert.deepEqual(retiredRepo.missed, []);
    assert.equal(
      retiredRepo.actions.length,
      retiredListCallsBeforeTick,
      "sibling tick must not re-fetch schedule-list for a repo whose only overdue rows are unregistered builtins",
    );
  } finally {
    console.warn = originalWarn;
    await scheduler.close();
  }
});

test("a previously unregistered builtin resumes normal scheduling once registered or updated", async () => {
  const clock = fakeClock("2026-08-27T10:00:00.000Z"),
    custom = createScheduleV1({
      scheduleId: "builtin-custom-probe",
      name: "Custom builtin",
      mode: "detect",
      spec: {
        trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-08-27T10:00:00.000Z" },
        target: { kind: "builtin", builtinId: "custom-probe" },
        mission: "Custom builtin.",
      },
      actor,
      occurredAt: "2026-08-27T10:00:00.000Z",
    }) as MutableSchedule,
    repo = fixtureRepo("custom-builtin", "local", [custom]),
    warnings: string[] = [],
    originalWarn = console.warn;
  let registered = false;
  console.warn = (message?: unknown) => warnings.push(String(message));
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    builtinRegistered: (builtinId) => registered && builtinId === "custom-probe",
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    assert.equal(clock.liveTimers().length, 0);
    assert.deepEqual(repo.fired, []);
    assert.equal(warnings.length, 1);

    // Once registered, refresh arms and fires the schedule normally.
    registered = true;
    await scheduler.refresh(repo.repoId);
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 60_000);
    clock.value = "2026-08-27T10:01:00.000Z";
    clock.liveTimers()[0]!.callback();
    await waitUntil(() => repo.fired.length === 1);
    assert.deepEqual(repo.fired, ["builtin-custom-probe"]);

    // If updated to a different unregistered builtin, it stops arming again; updating to a registered one resumes.
    registered = false;
    custom.spec = {
      ...custom.spec,
      target: { kind: "builtin", builtinId: "other-retired" },
    };
    await scheduler.refresh(repo.repoId);
    assert.equal(clock.liveTimers().length, 0);
    assert.equal(warnings.length, 2);

    custom.spec = {
      ...custom.spec,
      target: { kind: "builtin", builtinId: "custom-probe" },
    };
    registered = true;
    await scheduler.refresh(repo.repoId);
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 60_000);
  } finally {
    console.warn = originalWarn;
    await scheduler.close();
  }
});

test("notifyNodeDisconnected only refreshes repos referencing that node and preserves builtin recovery rejections", async () => {
  const { offlineNodeGraceMs } = scheduleOrphanReapPolicy.defaultValue,
    claimedAt = "2026-12-16T08:00:00.000Z",
    clock = fakeClock(new Date(Date.parse(claimedAt) + offlineNodeGraceMs + 60_000).toISOString()),
    stuckBuiltin = schedule("builtin-ledger-backup");
  stuckBuiltin.spec.target = { kind: "builtin", builtinId: "ledger-backup" };
  stuckBuiltin.status.activeRun = {
    occurrenceId: "occ-builtin-1",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "local",
    claimFence: "claim-builtin-rejected",
    attemptIndex: 0,
  };
  const edgeRun = schedule("remote-agent-job");
  edgeRun.status.automaticEvaluatedThrough = claimedAt;
  edgeRun.status.activeRun = {
    occurrenceId: "occ-edge-1",
    kind: "scheduled",
    scheduledFor: claimedAt,
    claimedAt,
    nodeId: "edge-node-a",
    claimFence: "claim-edge-a",
    attemptIndex: 0,
    dispatchId: "dispatch-edge-a",
    runtimeSessionId: "runtime-edge-a",
  };
  let edgeOnline = true;
  const localStuckRepo = fixtureRepo("local-stuck-builtin", "local", [stuckBuiltin]),
    centerEdgeRepo = fixtureRepo("center-edge-repo", "remote-center", [edgeRun]),
    originalRun = localStuckRepo.cell.run;
  let allowSettle = false;
  localStuckRepo.cell.run = async (action, binding, signal) => {
    if (action.kind === "schedule-settle" && !allowSettle) {
      localStuckRepo.actions.push("schedule-settle");
      return {
        outcome: "op_rejected",
        opId: "op:rejected-builtin",
        code: "authorization_denied",
        origin: "daemon",
        evidence: "rejection:authorization_denied",
      } as Awaited<ReturnType<RepoCell["run"]>>;
    }
    return originalRun(action, binding, signal);
  };
  const warnings: string[] = [],
    originalWarn = console.warn;
  console.warn = (message?: unknown) => warnings.push(String(message));
  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [localStuckRepo.repoId, localStuckRepo.cell],
      [centerEdgeRepo.repoId, centerEdgeRepo.cell],
    ]),
    localBinding,
    assignedNodeOnline: (_repoId, nodeId) => (nodeId === "edge-node-a" ? edgeOnline : false),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    assert.equal(localStuckRepo.actions.filter((k) => k === "schedule-settle").length, 1);
    const localListsAfterStart = localStuckRepo.actions.filter((k) => k === "schedule-list").length;
    const centerListsAfterStart = centerEdgeRepo.actions.filter((k) => k === "schedule-list").length;

    // 1. Disconnecting an unrelated node must trigger 0 list reads and 0 settle writes on any repo.
    await scheduler.notifyNodeDisconnected("edge-node-unrelated");
    assert.equal(localStuckRepo.actions.filter((k) => k === "schedule-list").length, localListsAfterStart);
    assert.equal(centerEdgeRepo.actions.filter((k) => k === "schedule-list").length, centerListsAfterStart);
    assert.equal(localStuckRepo.actions.filter((k) => k === "schedule-settle").length, 1);

    // 2. Disconnecting edge-node-a refreshes ONLY center-edge-repo and reaps its orphan,
    //    without touching local-stuck-builtin or clearing its rejection latch.
    edgeOnline = false;
    await scheduler.notifyNodeDisconnected("edge-node-a");
    assert.equal(localStuckRepo.actions.filter((k) => k === "schedule-list").length, localListsAfterStart);
    assert.equal(localStuckRepo.actions.filter((k) => k === "schedule-settle").length, 1);
    assert.equal(centerEdgeRepo.settledActions.length, 1);
    assert.equal(edgeRun.status.activeRun, null);

    // 3. Non-auth background refresh ({ preserveRejections: true }) keeps the rejection latch intact.
    await scheduler.refresh(localStuckRepo.repoId, { preserveRejections: true });
    assert.equal(localStuckRepo.actions.filter((k) => k === "schedule-settle").length, 1);

    // 4. Positive control: explicit refresh (e.g. post-login) clears the latch and settles once.
    allowSettle = true;
    await scheduler.refresh(localStuckRepo.repoId);
    assert.equal(localStuckRepo.actions.filter((k) => k === "schedule-settle").length, 2);
    assert.equal(stuckBuiltin.status.activeRun, null);
  } finally {
    console.warn = originalWarn;
    await scheduler.close();
  }
});
