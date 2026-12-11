// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { closeCell, performOpenRegistered } from "../src/daemon-host/daemon-host-registry.ts";
import type { DaemonHostRegistryContext } from "../src/daemon-host/daemon-host-context.ts";
import type { RepoCell, RepoCellStatus } from "../src/daemon-host/repo-cell-types.ts";
import { makeScheduleScheduler } from "../src/daemon-host/schedule-scheduler.ts";
import { rosterRepo } from "./daemon-host-recovery.fixture.ts";
import {
  openBootstrappedRepoCell,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
} from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("A: registry attached recovery wakes a skipped due builtin without refreshing duplicate status", async (t) => {
  const parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-attached-wakeup-"))),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    now = "2026-08-27T10:01:00.000Z",
    actor = { principal: { personId: "wakeup-probe" }, executor: null },
    cells = new Map<string, RepoCell>(),
    timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  rosterRepo(rootDir, "recovering");
  const registered = registerDaemonRepo({
    canonicalRoot: rootDir,
    repoId: "recovering",
    userRoot,
    createConvenienceLinks: false,
  }).repo;
  function repository(repoId: string, everyMs: number) {
    const schedule = createScheduleV1({
      scheduleId: `builtin-${repoId}`,
      name: repoId,
      mode: "detect",
      state: "armed",
      actor,
      occurredAt: "2026-08-27T10:00:00.000Z",
      spec: {
        trigger: { kind: "interval", everyMs, anchorAt: "2026-08-27T10:00:00.000Z" },
        target: { kind: "builtin", builtinId: "ledger-backup" },
        mission: "Wakeup probe",
      },
    });
    const actions: string[] = [];
    let state: RepoCellStatus["state"] = "attached",
      inFlight = 0,
      cursor = schedule.status.automaticEvaluatedThrough;
    const cell = {
      close: async () => {},
      scheduleOccurrenceSettlementOwner: async () => "runtime-attempt" as const,
      status: () => ({
        repoId,
        rootDir,
        mode: "local",
        state,
        generation: 1,
        queueDepth: 0,
        lastError: null,
        causeClass: null,
        recoveryMs: 0,
      }),
      run: async (action: Readonly<Record<string, unknown>>) => {
        inFlight += 1;
        try {
          actions.push(String(action.kind));
          if (action.kind === "schedule-list")
            return {
              outcome: "applied",
              evidence: "schedule-list:1",
              schedules: [
                {
                  ...schedule,
                  definitionRevision: 1,
                  status: { ...schedule.status, automaticEvaluatedThrough: cursor },
                  nextRunAt: null,
                },
              ],
            };
          assert.equal(action.kind, "schedule-run-now");
          cursor = String(action.scheduledFor);
          return { outcome: "applied" };
        } finally {
          inFlight -= 1;
        }
      },
    } as unknown as RepoCell;
    return {
      cell,
      actions,
      setState: (value: RepoCellStatus["state"]) => {
        state = value;
      },
      inFlight: () => inFlight,
    };
  }
  const recovering = repository("recovering", 60_000),
    distant = repository("distant", 6 * 3_600_000),
    scheduler = makeScheduleScheduler({
      cells,
      now: () => now,
      localBinding: () => ({ actor, source: "local" }),
      setTimer: (callback, delay) => {
        const timer = { callback, delay, cleared: false };
        timers.push(timer);
        return timer as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        (timer as unknown as (typeof timers)[number]).cleared = true;
      },
    });
  let onStatus!: (status: RepoCellStatus) => void,
    notifications = 0;
  const context = {
    input: {
      daemonId: "wakeup-probe",
      userRoot,
      onRepoStatusChange: () => {
        notifications += 1;
      },
    },
    cells,
    warming: new Map(),
    unavailable: new Map(),
    closing: false,
    scheduleScheduler: scheduler,
    onAutoClaimTrigger: () => undefined,
    writerEpochFence: () => undefined,
    runtimePorts: {},
    settleWarming: () => {},
    openCell: async (input: Parameters<DaemonHostRegistryContext["openCell"]>[0]) => {
      onStatus = input.onStatus!;
      return recovering.cell;
    },
  } as unknown as DaemonHostRegistryContext;
  try {
    await performOpenRegistered(context, {
      repoId: registered.repoId,
      canonicalRoot: rootDir,
      authoredBranch: registered.authoredBranch!,
      mode: "local",
    });
    cells.set("distant", distant.cell);
    recovering.setState("unavailable");
    onStatus(recovering.cell.status());
    await scheduler.start(); // completed reconciliation, rather than an outstanding await
    assert.deepEqual(recovering.actions, []);
    assert.equal(recovering.inFlight() + distant.inFlight(), 0);
    const sleeping = timers.filter((timer) => !timer.cleared);
    assert.equal(sleeping.length, 1);
    assert.equal(sleeping[0]!.delay, 6 * 3_600_000 - 60_000);
    recovering.setState("attached");
    onStatus(recovering.cell.status());
    await new Promise<void>((resolve) => setImmediate(resolve)); // drain queued status work, without firing timers
    assert.equal(notifications, 2);
    assert.deepEqual(recovering.actions, ["schedule-list"]);
    assert.equal(sleeping[0]!.cleared, true);
    assert.equal(recovering.inFlight() + distant.inFlight(), 0);
    const due = timers.filter((timer) => !timer.cleared);
    assert.equal(due.length, 1);
    assert.equal(due[0]!.delay, 0);
    onStatus(recovering.cell.status());
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(notifications, 3);
    assert.deepEqual(recovering.actions, ["schedule-list"], "attached -> attached must not refresh again");
    assert.equal(timers.filter((timer) => !timer.cleared).length, 1);
    due[0]!.cleared = true;
    due[0]!.callback();
    await scheduler.refresh();
    assert.equal(recovering.actions.filter((kind) => kind === "schedule-run-now").length, 1);
    t.diagnostic(
      "A regression: start settled; inFlight=0; sleep=21540000ms; recovery clears sleep, lists once, arms 0ms, duplicate attached does not refresh, and the due timer claims once.",
    );
  } finally {
    scheduler.close();
    removeTempRepository(parent);
  }
});

test("remote-edge session expiry pauses with a login instruction and resumes after refresh", async (t) => {
  const timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [],
    actor = { principal: { personId: "scheduler-session" }, executor: null },
    cell = {
      scheduleOccurrenceSettlementOwner: async () => "runtime-attempt" as const,
      status: () => ({ repoId: "edge", rootDir: "/missing", mode: "remote-edge", state: "attached" }),
    } as unknown as RepoCell,
    cells = new Map([["edge", cell]]),
    warnings: string[] = [],
    originalWarn = console.warn;
  let authenticated = false;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  const scheduler = makeScheduleScheduler({
    cells,
    now: () => "2026-08-27T10:00:00.000Z",
    localBinding: () => ({ actor, source: "local" }),
    remoteEdgeAction: async () => {
      if (!authenticated)
        throw Object.assign(new Error("Sign in with Keycloak before performing this action."), {
          code: "authentication_required",
        });
      return { outcome: "applied", evidence: "schedule-list:0", schedules: [] };
    },
    setTimer: (callback, delay) => {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      (timer as unknown as (typeof timers)[number]).cleared = true;
    },
  });
  t.after(() => {
    console.warn = originalWarn;
    scheduler.close();
  });
  await scheduler.start();
  assert.match(warnings[0]!, /Run `ha bootstrap --operation login` on this edge/u);
  assert.equal(timers.find((timer) => !timer.cleared)?.delay, 60_000);
  authenticated = true;
  await scheduler.refresh();
  assert.equal(warnings.length, 1, "a healthy refresh clears the paused session state");
});

for (const rejectMissed of [false, true])
  test(`B: continuously attached builtin wakes after mixed missed settlement (peer rejected=${rejectMissed})`, async (t) => {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-mixed-missed-"))),
      actor = { principal: { personId: "wakeup-probe" }, executor: null },
      anchor = "2026-08-27T10:00:00.000Z",
      cells = new Map<string, RepoCell>(),
      timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
    let now = "2026-08-27T10:03:00.000Z";
    function repository(repoId: string, everyMs: number, reject = false) {
      const rootDir = path.join(parent, repoId),
        schedule = createScheduleV1({
          scheduleId: `builtin-${repoId}`,
          name: repoId,
          mode: "detect",
          state: "armed",
          actor,
          occurredAt: anchor,
          spec: {
            trigger: { kind: "interval", everyMs, anchorAt: anchor },
            target: { kind: "builtin", builtinId: "ledger-backup" },
            mission: "Mixed missed settlement probe",
          },
        }),
        actions: Readonly<Record<string, unknown>>[] = [];
      let cursor = schedule.status.automaticEvaluatedThrough,
        inFlight = 0;
      const cell = {
        scheduleOccurrenceSettlementOwner: async () => "runtime-attempt" as const,
        status: () => ({ repoId, rootDir, mode: "local", state: "attached", generation: 1 }),
        run: async (action: Readonly<Record<string, unknown>>) => {
          inFlight += 1;
          try {
            actions.push(action);
            if (action.kind === "schedule-list")
              return {
                outcome: "applied",
                evidence: "schedule-list:1",
                schedules: [
                  {
                    ...schedule,
                    definitionRevision: 1,
                    status: { ...schedule.status, automaticEvaluatedThrough: cursor },
                    nextRunAt: null,
                  },
                ],
              };
            assert.ok(action.kind === "schedule-missed" || action.kind === "schedule-run-now");
            if (reject && action.kind === "schedule-missed")
              return {
                outcome: "op_rejected",
                code: "authorization_denied",
                origin: "daemon",
                evidence: "rejection:authorization_denied",
              };
            cursor = String(action.kind === "schedule-missed" ? action.to : action.scheduledFor);
            return { outcome: "applied" };
          } finally {
            inFlight -= 1;
          }
        },
      } as unknown as RepoCell;
      cells.set(repoId, cell);
      return { cell, actions, cursor: () => cursor, inFlight: () => inFlight };
    }
    const canonical = repository("canonical", 60_000),
      peer = repository("rejected-peer", 60_000, rejectMissed),
      distant = repository("distant", 48 * 60_000),
      scheduler = makeScheduleScheduler({
        cells,
        now: () => now,
        localBinding: () => ({ actor, source: "local" }),
        setTimer: (callback, delay) => {
          const timer = { callback, delay, cleared: false };
          timers.push(timer);
          return timer as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (timer) => {
          (timer as unknown as (typeof timers)[number]).cleared = true;
        },
      });
    try {
      await scheduler.start();
      assert.equal(canonical.cell.status().state, "attached");
      assert.equal(canonical.inFlight() + peer.inFlight() + distant.inFlight(), 0);
      assert.equal(canonical.cursor(), "2026-08-27T10:02:00.000Z");
      assert.deepEqual(
        canonical.actions
          .filter(({ kind }) => kind !== "schedule-list")
          .map(({ kind, from, to, count }) => ({ kind, from, to, count })),
        [
          {
            kind: "schedule-missed",
            from: "2026-08-27T10:01:00.000Z",
            to: "2026-08-27T10:02:00.000Z",
            count: 2,
          },
        ],
      );
      assert.equal(peer.cursor(), rejectMissed ? anchor : canonical.cursor());
      const live = timers.filter((timer) => !timer.cleared);
      assert.equal(live.length, 1);
      t.diagnostic(
        JSON.stringify({
          rejectMissed,
          observedAt: now,
          attached: canonical.cell.status().state,
          inFlight: 0,
          canonicalCursor: canonical.cursor(),
          canonicalRuns: canonical.actions.filter(({ kind }) => kind === "schedule-run-now").length,
          missedThrough: canonical.cursor(),
          unaccountedOccurrence: "2026-08-27T10:03:00.000Z",
          timerDelayMs: live[0]!.delay,
          timerDueAt: new Date(Date.parse(now) + live[0]!.delay).toISOString(),
        }),
      );
      assert.equal(
        live[0]!.delay,
        0,
        "settled canonical backlog must expose its admitted 10:03 occurrence immediately",
      );
      live[0]!.cleared = true;
      live[0]!.callback();
      await scheduler.refresh(); // join the queued tick; no wall-clock sleep or retry
      assert.deepEqual(
        canonical.actions.filter(({ kind }) => kind === "schedule-run-now").map(({ scheduledFor }) => scheduledFor),
        ["2026-08-27T10:03:00.000Z"],
      );
      now = "2026-08-27T10:04:00.000Z";
      const next = timers.filter((timer) => !timer.cleared);
      assert.equal(next.length, 1);
      assert.equal(next[0]!.delay, 60_000);
      next[0]!.cleared = true;
      next[0]!.callback();
      await scheduler.refresh();
      assert.equal(canonical.cursor(), now);
    } finally {
      scheduler.close();
      removeTempRepository(parent);
    }
  });

test("performOpenRegistered closes discarded cells safely and preserves the original error if close throws", async () => {
  const parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-open-safe-close-"))),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "safe-close");
  const registered = registerDaemonRepo({
    canonicalRoot: rootDir,
    repoId: "safe-close",
    userRoot,
    createConvenienceLinks: false,
  }).repo;
  try {
    let closeCalls = 0;
    const context = {
      input: { daemonId: "safe-close-test", userRoot },
      cells: new Map<string, RepoCell>(),
      warming: new Map(),
      unavailable: new Map(),
      closing: true,
      scheduleScheduler: { refresh: async () => undefined },
      writerEpochFence: () => undefined,
      runtimePorts: {},
      settleWarming: () => undefined,
      openCell: async () =>
        ({
          status: () => ({ repoId: registered.repoId, rootDir, mode: "local", state: "attached" }),
          close: async () => {
            closeCalls += 1;
            throw new Error("discard close failed");
          },
        }) as unknown as RepoCell,
    } as unknown as DaemonHostRegistryContext;
    await assert.rejects(
      performOpenRegistered(context, {
        repoId: registered.repoId,
        canonicalRoot: rootDir,
        authoredBranch: registered.authoredBranch!,
        mode: "local",
      }),
      /discard close failed/u,
    );
    assert.equal(closeCalls, 1, "discard close failure must not trigger a second close in catch");
  } finally {
    removeTempRepository(parent);
  }
});

test("RepoCell runtime outcome delivered during close does not settle against the closed cell", async () => {
  const parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-runtime-outcome-close-"))),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "runtime-outcome-close";
  rosterRepo(rootDir, repoId);
  const registered = registerDaemonRepo({
    canonicalRoot: rootDir,
    repoId,
    userRoot,
    createConvenienceLinks: false,
  }).repo;
  let runtimeOutcome!: (event: never) => void;
  let settlements = 0;
  const cells = new Map<string, RepoCell>();
  const context = {
    input: { daemonId: "runtime-outcome-close-test", userRoot },
    cells,
    openings: new Map(),
    warming: new Map(),
    unavailable: new Map(),
    closing: false,
    scheduleScheduler: { refresh: async () => undefined },
    writerEpochFence: () => undefined,
    runtimePorts: {},
    settleWarming: () => undefined,
    decisionPointExecutorFor: () => ({
      settle: async () => {
        settlements += 1;
      },
    }),
    openCell: async (input: Parameters<DaemonHostRegistryContext["openCell"]>[0]) => {
      runtimeOutcome = input.onRuntimeOutcome! as (event: never) => void;
      return openBootstrappedRepoCell(input);
    },
  } as unknown as DaemonHostRegistryContext;

  try {
    await performOpenRegistered(context, {
      repoId: registered.repoId,
      canonicalRoot: rootDir,
      authoredBranch: registered.authoredBranch!,
      mode: "local",
    });
    const outcome = {
      schema: "agent-runtime-event/v1",
      type: "runtime_session_outcome_observed",
      occurredAt: "2026-12-06T00:00:00.000Z",
      payload: { runtimeSessionId: "runtime-close-race" },
    } as never;
    const closing = closeCell(context, repoId);
    runtimeOutcome(outcome);
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(settlements, 0, "closed RepoCell must not receive a runtime outcome settlement");
    await closing;
    assert.equal(cells.has(repoId), false);
  } finally {
    removeTempRepository(parent);
  }
});
