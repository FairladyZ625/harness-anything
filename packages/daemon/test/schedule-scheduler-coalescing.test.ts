// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { DaemonRepoMode, ScheduleV1 } from "@harness-anything/kernel";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { makeScheduleScheduler } from "../src/daemon-host/schedule-scheduler.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell-types.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const actor = { principal: { personId: "schedule-coalescing-test" }, executor: null } as const;
const localBinding = () => ({ actor, source: "local" as const });

function makeSchedule(scheduleId: string, everyMs = 30 * 60_000): ScheduleV1 {
  return createScheduleV1({
    scheduleId,
    name: scheduleId,
    mode: "detect",
    spec: {
      trigger: { kind: "interval", everyMs, anchorAt: "2026-08-27T10:00:00.000Z" },
      target: { kind: "agent", agentId: "worker" },
      mission: `Run ${scheduleId}.`,
    },
    actor,
    occurredAt: "2026-08-27T10:00:00.000Z",
  });
}

function makeFakeClock(initial: string) {
  type FakeTimer = { callback: () => void; delayMs: number; cleared: boolean; unref: () => void };
  const timers: FakeTimer[] = [];
  const clock = {
    value: initial,
    now: () => clock.value,
    setTimer: (callback: () => void, delayMs: number) => {
      const handle: FakeTimer = {
        callback: () => {
          handle.cleared = true;
          callback();
        },
        delayMs,
        cleared: false,
        unref: () => {},
      };
      timers.push(handle);
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      (handle as unknown as FakeTimer).cleared = true;
    },
    liveTimers: () => timers.filter((t) => !t.cleared),
  };
  return clock;
}

function makeFixtureRepo(
  repoId: string,
  schedules: ScheduleV1[],
  options: { readonly mode?: DaemonRepoMode; readonly rootDir?: string } = {},
) {
  let listCalls = 0;
  let firedCount = 0;
  let missedCount = 0;
  const rootDir = options.rootDir ?? `/tmp/${repoId}-nonexistent`;
  let gate: Promise<void> | null = null;
  const fixture = {
    repoId,
    rootDir,
    schedules,
    get listCalls() {
      return listCalls;
    },
    get firedCount() {
      return firedCount;
    },
    get missedCount() {
      return missedCount;
    },
    setGate(next: Promise<void> | null) {
      gate = next;
    },
    cell: {
      scheduleOccurrenceSettlementOwner: async () => "runtime-attempt",
      hasBuiltinExecutor: async () => true,
      status: () => ({
        repoId,
        rootDir,
        mode: options.mode ?? "local",
        state: "attached" as const,
        generation: 1,
        queueDepth: 0,
        lastError: null,
        causeClass: null,
        recoveryMs: 0,
      }),
      run: async (action: Readonly<Record<string, unknown>> & { readonly kind: string }) => {
        if (gate) await gate;
        if (action.kind === "schedule-list") {
          listCalls += 1;
          return {
            outcome: "applied",
            opId: `read:schedule-list:${repoId}:${listCalls}`,
            revision: listCalls,
            evidence: `schedule-list:${listCalls}`,
            schedules: fixture.schedules.map((s) => ({
              ...s,
              definitionRevision: 1,
              nextRunAt: "2026-08-27T10:30:00.000Z",
            })),
          };
        }
        if (action.kind === "schedule-run-now") {
          firedCount += 1;
          const target = fixture.schedules.find((s) => s.scheduleId === action.scheduleId);
          if (target) target.status.automaticEvaluatedThrough = String(action.scheduledFor);
          return { outcome: "applied", opId: `run:${firedCount}` };
        }
        if (action.kind === "schedule-missed") {
          missedCount += 1;
          const target = fixture.schedules.find((s) => s.scheduleId === action.scheduleId);
          if (target) target.status.automaticEvaluatedThrough = String(action.to);
          return { outcome: "applied", opId: `missed:${missedCount}` };
        }
        return { outcome: "applied" };
      },
      read: async () => ({ ok: true, status: "ready", session: null, result: null, settlement: null }),
    } as unknown as RepoCell,
  };
  return fixture;
}

test("schedule-scheduler: concurrent refresh(repoA) and refresh(repoB) coalesce into 1 pass touching only dirty repos", async () => {
  const clock = makeFakeClock("2026-08-27T10:00:00.000Z");
  const repoA = makeFixtureRepo("repo-a", [makeSchedule("sched-a")]);
  const repoB = makeFixtureRepo("repo-b", [makeSchedule("sched-b")]);
  const repoC = makeFixtureRepo("repo-c", [makeSchedule("sched-c")]);
  const repoD = makeFixtureRepo("repo-d", [makeSchedule("sched-d")]);

  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [repoA.repoId, repoA.cell],
      [repoB.repoId, repoB.cell],
      [repoC.repoId, repoC.cell],
      [repoD.repoId, repoD.cell],
    ]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await scheduler.start();
    assert.equal(repoA.listCalls, 1);
    assert.equal(repoB.listCalls, 1);
    assert.equal(repoC.listCalls, 1);
    assert.equal(repoD.listCalls, 1);

    // Fire overlapping targeted refreshes for repoA and repoB (plus duplicates)
    await Promise.all([
      scheduler.refresh("repo-a"),
      scheduler.refresh("repo-b"),
      scheduler.refresh("repo-a"),
      scheduler.refresh("repo-b"),
    ]);

    // Exactly 1 additional read each for dirty repos; 0 reads for untouched clean repos!
    assert.equal(repoA.listCalls, 2);
    assert.equal(repoB.listCalls, 2);
    assert.equal(repoC.listCalls, 1, "clean repoC must not be re-read on targeted refresh(repoA/repoB)");
    assert.equal(repoD.listCalls, 1, "clean repoD must not be re-read on targeted refresh(repoA/repoB)");

    // Overlapping refreshes while a pass is in flight coalesce into a single follow-up pass
    let releaseGate!: () => void;
    repoA.setGate(new Promise<void>((resolve) => (releaseGate = resolve)));
    const first = scheduler.refresh("repo-a");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const queued = Promise.all([scheduler.refresh("repo-a"), scheduler.refresh("repo-b"), scheduler.refresh("repo-a")]);
    repoA.setGate(null);
    releaseGate();
    await Promise.all([first, queued]);

    assert.equal(repoA.listCalls, 4, "1 in-flight + 1 coalesced follow-up pass");
    assert.equal(repoB.listCalls, 3, "1 coalesced follow-up pass");
    assert.equal(repoC.listCalls, 1);
    assert.equal(repoD.listCalls, 1);
  } finally {
    await scheduler.close();
  }
});

test("schedule-scheduler: coalesces refresh(repoId) with tick() and avoids re-reading unrelated non-due repos", async () => {
  const clock = makeFakeClock("2026-08-27T10:00:00.000Z");
  const dueRepo = makeFixtureRepo("due-repo", [makeSchedule("fast", 30 * 60_000)]);
  const laterRepo = makeFixtureRepo("later-repo", [makeSchedule("slow", 120 * 60_000)]);
  const dirtyRepo = makeFixtureRepo("dirty-repo", [makeSchedule("other", 120 * 60_000)]);

  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [dueRepo.repoId, dueRepo.cell],
      [laterRepo.repoId, laterRepo.cell],
      [dirtyRepo.repoId, dirtyRepo.cell],
    ]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await scheduler.start();
    assert.equal(dueRepo.listCalls, 1);
    assert.equal(laterRepo.listCalls, 1);
    assert.equal(dirtyRepo.listCalls, 1);
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 30 * 60_000);

    // Advance to due-repo's wakeAt and trigger timer tick + targeted refresh("dirty-repo") together
    clock.value = "2026-08-27T10:30:00.000Z";
    clock.liveTimers()[0]!.callback();
    await scheduler.refresh("dirty-repo");

    assert.equal(dueRepo.firedCount, 1);
    // due-repo read once before fire + once in post-fire reconcile; dirty-repo read once; later-repo untouched!
    assert.equal(dirtyRepo.listCalls, 2);
    assert.equal(laterRepo.listCalls, 1, "non-due, non-dirty repo must not be re-fetched during tick()");
  } finally {
    await scheduler.close();
  }
});

test("schedule-scheduler: caches harness.yaml admissionWindowMs by (path, mtimeMs, size) and evicts on detach", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "ha-sched-yaml-cache-"));
  const harnessDir = path.join(tempRoot, "harness");
  mkdirSync(harnessDir, { recursive: true });
  const configPath = path.join(harnessDir, "harness.yaml");
  writeFileSync(
    configPath,
    "schema: harness-config/v1\nsettings:\n  schedule:\n    admissionWindowMs: 120000\n",
    "utf8",
  );

  let configReads = 0;
  const clock = makeFakeClock("2026-08-27T10:00:00.000Z");
  const repo = makeFixtureRepo("yaml-repo", [makeSchedule("probe", 30 * 60_000)], { rootDir: tempRoot });
  const cells = new Map([[repo.repoId, repo.cell]]);

  const scheduler = makeScheduleScheduler({
    cells,
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    readConfigText: (filePath) => {
      configReads += 1;
      return readFileSync(filePath, "utf8");
    },
  });

  try {
    await scheduler.start();
    assert.equal(configReads, 1, "first refresh reads harness.yaml once");

    // Repeated refreshes while harness.yaml is unchanged must hit the (path, mtimeMs, size) cache
    clock.value = "2026-08-27T10:31:30.000Z";
    await scheduler.refresh("yaml-repo");
    await scheduler.refresh("yaml-repo");
    await scheduler.refresh();
    assert.equal(configReads, 1, "unchanged harness.yaml must not be re-read on subsequent refreshes");
    // 10:31:30 is within 120s admission window -> admitted (delayMs === 0), not missed
    assert.equal(clock.liveTimers().length, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 0);

    // Modify harness.yaml (changes size & mtime) -> cache invalidates and reads once more
    writeFileSync(
      configPath,
      "schema: harness-config/v1\nsettings:\n  schedule:\n    admissionWindowMs: 30000\n# updated\n",
      "utf8",
    );
    await scheduler.refresh("yaml-repo");
    assert.equal(configReads, 2, "modified harness.yaml must invalidate cache and re-read once");
    assert.equal(repo.missedCount, 1, "shrinking admissionWindowMs to 30s must classify 10:30 as missed at 10:31:30");

    // Detach cleanup: removing cell and refreshing clears timers cleanly
    cells.delete(repo.repoId);
    await scheduler.refresh(repo.repoId);
    assert.equal(clock.liveTimers().length, 0);
  } finally {
    await scheduler.close();
    removeTempRepository(tempRoot);
  }
});

test("automatic retries back off individually and never reread a clean repository", async () => {
  const clock = makeFakeClock("2026-08-27T10:00:00.000Z");
  const slow = makeFixtureRepo("slow", []),
    clean = makeFixtureRepo("clean", []);
  let calls = 0;
  const run = slow.cell.run;
  slow.cell.run = async (...args) => {
    if (++calls > 6) return run(...args);
    throw Object.assign(new Error("waiting for projection"), { code: "projection_pending" });
  };
  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [slow.repoId, slow.cell],
      [clean.repoId, clean.cell],
    ]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000]) {
      const timers = clock.liveTimers();
      assert.deepEqual(
        timers.map((t) => t.delayMs),
        [delay],
      );
      clock.value = new Date(Date.parse(clock.now()) + delay).toISOString();
      timers[0]!.callback();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(calls, 7);
    assert.equal(clean.listCalls, 1);
    assert.deepEqual(clock.liveTimers(), []);
  } finally {
    await scheduler.close();
  }
});

test("an automatic retry consumes the slow list result once without starving that repository", async () => {
  const clock = makeFakeClock("2026-08-27T10:00:00.000Z");
  const repo = makeFixtureRepo("delayed", [makeSchedule("after-deadline")]);
  const pending = Promise.withResolvers<void>();
  repo.setGate(pending.promise);
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    assert.equal(clock.liveTimers()[0]!.delayMs, 1000);
    pending.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    clock.value = "2026-08-27T10:00:01.000Z";
    clock.liveTimers()[0]!.callback();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(repo.listCalls, 1);
    assert.equal(clock.liveTimers()[0]!.delayMs, 1799000);
  } finally {
    pending.resolve();
    await scheduler.close();
  }
});

test("an explicit invalidation supersedes a delayed schedule answer", async () => {
  const clock = makeFakeClock("2026-08-27T10:00:00.000Z");
  const repo = makeFixtureRepo("invalidated", [makeSchedule("removed")]);
  const pending = Promise.withResolvers<void>();
  repo.setGate(pending.promise);
  const scheduler = makeScheduleScheduler({
    cells: new Map([[repo.repoId, repo.cell]]),
    localBinding,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  try {
    await scheduler.start();
    pending.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    repo.schedules.length = 0;
    await scheduler.refresh(repo.repoId);
    assert.equal(repo.listCalls, 2);
    assert.deepEqual(clock.liveTimers(), []);
  } finally {
    pending.resolve();
    await scheduler.close();
  }
});
