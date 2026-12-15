// Consolidated test case bodies for schedule-builtin-executor.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { DaemonHostRegistryContext } from "../src/daemon-host/daemon-host-context.ts";
import { closeCell, performOpenRegistered } from "../src/daemon-host/daemon-host-registry.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { appendRuntimeWorkerRecord } from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import type { ScheduleGuiRowDto, SchedulesListResult } from "../src/daemon-host/protocol/schedules-contract.ts";
import type { RepoCell, RepoCellStatus } from "../src/daemon-host/repo-cell-types.ts";
import { seedBuiltinSchedules } from "../src/daemon-host/schedule-builtin-executor.ts";
import { makeScheduleScheduler } from "../src/daemon-host/schedule-scheduler.ts";
import { rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import { fleetNodeOwners } from "./fleet-store.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import {
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
} from "./repo-settings.fixture.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createSchedulerAttachedWakeupCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  let case4!: Wave13CaseFn;
  case0 = async (t) => {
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
  };

  case1 = async (t) => {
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
  };

  const caseLoop2 = (rejectMissed: boolean, t: TestContext) =>
    (async (t) => {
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
    })(t);

  case3 = async () => {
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
  };

  case4 = async () => {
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
  };
  return { case0, case1, caseLoop2, case3, case4 };
}

export function createSchedulesGuiReadCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  const actor = withPolicyGroup(
    { actor: { principal: { personId: "schedule-operator" }, executor: null }, source: "local" as const },
    "admin",
  );

  const definition: AgentDefinitionSnapshot = {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId: "codex-schedules",
    installationId: "installation-schedules",
    kindId: "codex",
    providerId: "openai",
    model: "gpt-5.6-sol",
    reasoningEffort: "high",
    endpointKind: "official",
    baseUrlHash: null,
    authMode: "subscription",
  };

  function git(root: string, ...args: readonly string[]): void {
    execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  }

  function initHarnessRepo(root: string, name: string): void {
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      `schema: harness-anything/v1\nname: ${name}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
    );
    git(root, "add", "harness");
    git(root, "commit", "-qm", "base");
  }

  function scheduleRuntimePorts() {
    return {
      runtimeInstances: () => [
        {
          schemaVersion: 2 as const,
          instanceId: definition.instanceId,
          name: "Schedule Codex",
          kindId: definition.kindId,
          installationId: definition.installationId,
          providerId: definition.providerId,
          models: [definition.model],
          defaultModel: definition.model,
          enabled: true,
          permissionMode: "workspace-write" as const,
          codex: {},
          authMode: definition.authMode,
          authState: "configured" as const,
          authReadiness: { status: "ready" as const, code: null, hint: null },
          isolationState: "enforced" as const,
        },
      ],
      prepareRuntimeLaunch: async (_instanceId: string, request: { cwd: string; prompt: string }) => ({
        definition,
        installation: {
          installationId: definition.installationId,
          kindId: definition.kindId,
          executablePath: "/opt/test/codex",
          version: "1.0.0",
          observedAt: "2026-08-27T00:00:00.000Z",
        },
        executablePath: "/opt/test/codex",
        args: [],
        env: {},
        cwd: request.cwd,
        prompt: request.prompt,
      }),
      prepareDaemonGitEnvironment: async () => null,
    };
  }

  case0 = async (context) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedules-gui-local-"));
    let output: ((chunk: string) => void) | null = null,
      exit: ((code: number | null) => void) | null = null;
    try {
      git(root, "init", "-q");
      git(root, "config", "user.name", "Schedule GUI Test");
      git(root, "config", "user.email", "schedule-gui@example.invalid");
      git(root, "commit", "--allow-empty", "-qm", "base");
      const cell = await openRepoCell({
        repoId: "schedules-gui-local",
        rootDir: canonicalRoot(root),
        ownerId: "schedules-gui-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon"),
          daemonId: "schedules-gui-test",
          endpoint: path.join(root, ".daemon", "daemon.sock"),
        },
        ...scheduleRuntimePorts(),
        runtimeLaunch: (_prepared, persistence) => {
          const runtime = fixtureRuntimeProcess(context, persistence);
          appendRuntimeWorkerRecord(root, persistence.dispatchId, { kind: "process_started", pid: runtime.pid });
          return {
            ...runtime,
            onOutput: (listener: (chunk: string) => void) => {
              output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener: (code: number | null) => void) => {
              exit = listener;
            },
            terminate: () => undefined,
          };
        },
      });
      try {
        assert.equal(
          (
            await cell.run(
              {
                kind: "agent-install",
                declaration: {
                  schema: "agent-declaration/v1",
                  id: "probe-agent",
                  name: "Probe Agent",
                  instructions: "Run the exact probe mission.",
                  runtimes: [{ type: "codex", effort: "high" }],
                },
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        assert.equal(
          (
            await cell.run(
              {
                kind: "schedule-create",
                scheduleId: "heartbeat-probe",
                name: "Heartbeat probe",
                mode: "detect",
                everyMs: 300_000,
                agentId: "probe-agent",
                mission: "Inspect the repository and report success.",
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        // The GUI parses every read result through the daemon contract, so the
        // integration asserts that path: an invalid row shape must throw here, not
        // merely disagree with field expectations (a claimed-but-unlinked activeRun or a
        // lastRun without detail previously failed this parse).
        const list = async (): Promise<SchedulesListResult> =>
          parseDaemonReadResult(
            "repo.projection.read",
            await cell.read("repo.projection.read", { name: "schedule-plane" }),
          ).projection as SchedulesListResult;
        const initial = await list();
        assert.equal(initial.ok, true);
        assert.equal(initial.repoMode, "local");
        assert.equal(initial.viewerNodeId, "local");
        assert.equal(initial.schedules.length, 1);
        assert.deepEqual(initial.actions.create, { available: true, code: null, nextAction: null });
        assert.deepEqual(initial.options.agents, [
          { agentId: "probe-agent", name: "Probe Agent", runtimes: [{ type: "codex" }] },
        ]);
        assert.equal(initial.options.instances[0]?.instanceId, definition.instanceId);
        assert.deepEqual(initial.options.instances[0]?.models, [definition.model]);
        assert.deepEqual(initial.options.instances[0]?.efforts, ["minimal", "low", "medium", "high", "xhigh", "max"]);
        const created = initial.schedules[0] as ScheduleGuiRowDto;
        assert.equal(created.state, "armed");
        assert.equal(created.definitionResidency, "ledger");
        assert.deepEqual(created.trigger, {
          kind: "interval",
          everyMs: 300_000,
          expression: null,
          timezone: null,
          summary: "every 5m",
        });
        assert.equal(created.executionAvailability, "local");
        assert.equal(created.nextRunAt !== null, true);
        assert.equal(created.actions.runNow.available, true);
        assert.equal(created.actions.disable.available, true);
        assert.equal(created.actions.enable.available, false);

        const runNow = (await cell.run(
          { kind: "schedule-run-now", scheduleId: "heartbeat-probe", idempotencyKey: "gui-run-1" },
          actor,
        )) as unknown as { outcome: string; scheduleId?: string };
        assert.equal(runNow.outcome, "applied");
        assert.equal(runNow.scheduleId, "heartbeat-probe");

        const active = await list();
        const running = active.schedules[0] as ScheduleGuiRowDto;
        assert.notEqual(running.activeRun, null);
        assert.equal(running.activeRun!.nodeId, "local");
        assert.equal(running.activeRun!.attemptIndex, 0);
        assert.equal(running.activeRun!.kind, "manual");
        assert.equal(running.executionAvailability, "local");
        assert.equal(running.actions.runNow.available, false);
        assert.equal(running.actions.runNow.code, "schedule_single_flight_active");

        // Wait for the spawner to subscribe the stub's listeners, then observe
        // the transcript through the same runtime attach surface exposed to clients.
        await waitForArrival(
          async () => ((await (() => output !== null && exit !== null)()) ? true : null),
          watchDirectoryArrival(root),
        );
        const runtimeSessionId = running.activeRun!.runtimeSessionId;
        assert.notEqual(runtimeSessionId, null);
        const attached = await cell.attach(runtimeSessionId!);
        try {
          assert.equal(attached.initial.ok, true, JSON.stringify(attached.initial));
          output?.(
            `${JSON.stringify({ type: "thread.started", thread_id: "provider-schedules" })}\n` +
              `${JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", status: "completed" } })}\n` +
              `${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "done\nHARNESS-OUTCOME: succeeded" } })}\n` +
              `${JSON.stringify({ type: "turn.completed" })}\n`,
          );
          const pending = attached.initial.ok ? [...attached.initial.events] : [];
          for (;;) {
            const event = pending.shift() ?? (await attached.next());
            assert.notEqual(event, null, "runtime attach stream closed before provider activity arrived");
            assert.notEqual(event?.type, "exit", "runtime exited before provider activity was consumed");
            if (
              event?.type === "activity" &&
              event.activity === "message" &&
              event.content === "done\nHARNESS-OUTCOME: succeeded"
            )
              break;
          }
        } finally {
          attached.detach();
        }
        exit?.(0);
        await waitForArrival(
          async () =>
            (await (async () => {
              const read = await list();
              const row = read.schedules[0] as ScheduleGuiRowDto;
              if (row.activeRun !== null || row.lastRun === null) return false;
              if (row.lastRun.outcome !== "succeeded")
                throw new Error(`settlement outcome was ${row.lastRun.outcome}: ${row.lastRun.detail ?? ""}`);
              return true;
            })())
              ? true
              : null,
          watchDirectoryArrival(root),
        );
        const afterRun = (await list()).schedules[0] as ScheduleGuiRowDto;
        assert.notEqual(afterRun.lastRun!.runtimeSessionId, null);
        assert.equal(afterRun.lastRun!.nodeId, "local");
        assert.deepEqual(afterRun.lastRun!.runtime, {
          instanceId: definition.instanceId,
          kindId: definition.kindId,
          model: definition.model,
        });
        assert.equal(afterRun.missed.count, 0);
        assert.equal(afterRun.actions.runNow.available, true);

        assert.equal(
          (
            await cell.run(
              { kind: "schedule-disable", scheduleId: "heartbeat-probe", idempotencyKey: "gui-disable-1" },
              actor,
            )
          ).outcome,
          "applied",
        );
        const paused = (await list()).schedules[0] as ScheduleGuiRowDto;
        assert.equal(paused.state, "paused");
        assert.equal(paused.nextRunAt, null);
        assert.equal(paused.actions.runNow.available, false);
        assert.equal(paused.actions.runNow.code, "schedule_paused");
        assert.equal(paused.actions.enable.available, true);
        assert.equal(
          (
            await cell.run(
              {
                kind: "schedule-update",
                scheduleId: "heartbeat-probe",
                name: "Edited heartbeat",
                everyMs: 600_000,
                agentId: "probe-agent",
                mission: "Inspect the edited schedule.",
                reasoningEffort: "high",
                cwd: null,
                idempotencyKey: "gui-update-1",
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        const edited = (await list()).schedules[0] as ScheduleGuiRowDto;
        assert.equal(edited.name, "Edited heartbeat");
        assert.equal(edited.trigger.everyMs, 600_000);
        assert.equal(edited.mission, "Inspect the edited schedule.");
        assert.equal(
          (
            await cell.run(
              {
                kind: "schedule-delete",
                scheduleId: "heartbeat-probe",
                reason: "GUI integration retirement",
                idempotencyKey: "gui-delete-1",
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        assert.equal((await list()).schedules.length, 0);
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  };

  case1 = async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedules-gui-center-"));
    let host: Awaited<ReturnType<typeof openDaemonHost>> | null = null,
      owners: Awaited<ReturnType<typeof fleetNodeOwners>> | null = null;
    const repo = path.join(root, "center-repo"),
      userRoot = path.join(root, "center-user");
    try {
      mkdirSync(path.join(repo, "harness"), { recursive: true });
      git(repo, "init", "-q");
      git(repo, "config", "user.name", "Schedule Center Test");
      git(repo, "config", "user.email", "center@example.invalid");
      initHarnessRepo(repo, "schedules-gui-center");
      const prepared = await openRepoCell({
        repoId: "schedules-gui-center",
        rootDir: canonicalRoot(repo),
        ownerId: "schedule-fixture",
      });
      try {
        await seedBuiltinSchedules({ cell: prepared, binding: actor });
      } finally {
        await prepared.close();
      }
      registerDaemonRepo({
        canonicalRoot: repo,
        repoId: "schedules-gui-center",
        mode: "remote-center",
        userRoot,
        createConvenienceLinks: false,
      });
      owners = await fleetNodeOwners({
        userRoot,
        owners: { "edge-one": "operator" },
        repoIds: ["schedules-gui-center"],
      });
      host = await openDaemonHost({ daemonId: "schedules-gui-center", userRoot });
      await host.attachmentsSettled();
      const nodeAuth = owners.auth({ nodeId: "edge-one" });
      assert.equal(
        (
          await host.run(
            "schedules-gui-center",
            {
              kind: "schedule-create",
              scheduleId: "heartbeat-probe",
              name: "Heartbeat probe",
              mode: "detect",
              everyMs: 300_000,
              agentId: "probe-agent",
              mission: "Inspect the repository and report success.",
            },
            nodeAuth,
          )
        ).outcome,
        "applied",
      );
      signInAt(userRoot, "operator");
      const localAuth = {
        transportKind: "unix-socket" as const,
        unixSocketOwnerBoundary: {
          ownerUid: process.getuid?.() ?? 0,
          source: "unix-socket-filesystem-owner-boundary" as const,
        },
      };
      const list = async (): Promise<SchedulesListResult> =>
        parseDaemonReadResult(
          "repo.projection.read",
          await host.read("schedules-gui-center", "repo.projection.read", { name: "schedule-plane" }, localAuth),
        ).projection as SchedulesListResult;
      const joinedList = await list();
      const rowOf = (scheduleId: string) =>
          joinedList.schedules.find((row) => row.scheduleId === scheduleId) as ScheduleGuiRowDto,
        joined = rowOf("heartbeat-probe");
      assert.deepEqual(joined.claim, { nodeId: null, claimFence: null });
      // Idle topology is local; action admission still requires authenticated node ingress.
      assert.equal(joined.executionAvailability, "local");
      // The seeded builtin executes on the node holding the canonical cell.
      assert.equal(rowOf("builtin-ledger-backup").executionAvailability, "local");
      assert.equal(rowOf("builtin-ledger-backup").actions.runNow.code, "repo_mode_requires_center_ingress");
      const rejected = (await host.run(
        "schedules-gui-center",
        { kind: "schedule-run-now", scheduleId: "heartbeat-probe", idempotencyKey: "center-gui-1" },
        localAuth,
      )) as unknown as { outcome: string; code?: string };
      assert.equal(rejected.outcome, "op_rejected");
    } finally {
      await host?.close();
      await owners?.close();
      removeTempRepository(root);
    }
  };
  return { case0, case1 };
}
