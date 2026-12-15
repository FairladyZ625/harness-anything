// harness-test-tier: integration
import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { StatementSync } from "node:sqlite";
import test from "node:test";
import { fleetBaseBackupTrace } from "@harness-anything/storage";
import { assertPerformanceBudget } from "../../../tools/fixtures/performance-budget.ts";
import { makeScheduleScheduler } from "../src/daemon-host/schedule-scheduler.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell-types.ts";
import {
  attachActiveRuntime,
  createActiveRuntime,
  disposeActiveRuntimeObservations,
  runtimeHandleActivity,
} from "../src/daemon-host/runtime-spawn-active.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import { tasklessSettlementRuntime } from "./runtime-spawn-settlement.fixtures.ts";
import { fleetReplicationFixture, replicationRepoId } from "./fleet-replication.fixture.ts";

test(
  "replica.start, schedule reconciliation and worker output leave interactive reads responsive",
  { timeout: 90000 },
  async (t) => {
    const f = await fleetReplicationFixture(t);
    await f.openCenter();
    const read = () => f.host.read(replicationRepoId, "repo.tasks.list", {}, f.localAuth);
    const poll = async (method: "readNodeAutoDispatchCandidates" | "readNodeAutoClaimCandidates") => {
      const before = performance.now();
      const reply = await f.host[method](replicationRepoId, f.auth);
      assert.deepEqual(reply.candidates, []);
      return performance.now() - before;
    };
    await read();
    await poll("readNodeAutoDispatchCandidates");
    await poll("readNodeAutoClaimCandidates");
    const dispatchMs: number[] = [],
      claimMs: number[] = [];
    let walScans = 0,
      writes = 0,
      reads = 0,
      longestRead = 0,
      started = 0;
    const original = StatementSync.prototype.all;
    t.mock.method(StatementSync.prototype, "all", function (this: StatementSync, ...args: unknown[]) {
      if (/FROM replication_log WHERE sequence\s*>/iu.test(this.sourceSQL)) walScans++;
      return Reflect.apply(original, this, args);
    });
    const pinned = Promise.withResolvers<number>();
    const sample = () =>
      pinned.resolve(f.host.writeQueues().find((row) => row.repoId === replicationRepoId)!.queueDepth!);
    fleetBaseBackupTrace.asyncStart.subscribe(sample);
    const slow = Promise.withResolvers<void>();
    const healthy = new Set<string>();
    const cells = new Map<string, RepoCell>();
    for (let i = 0; i < 26; i++) {
      const repoId = "schedule-" + i;
      cells.set(repoId, {
        status: () => ({ repoId, rootDir: f.repo, mode: "local", state: "attached" }),
        run: async () => {
          started++;
          if (i === 0) await slow.promise;
          else {
            assert.ok(!healthy.has(repoId), "clean schedule read was repeated");
            healthy.add(repoId);
          }
          return {
            outcome: "applied",
            opId: "read:" + repoId,
            revision: 1,
            evidence: "schedule-list:1",
            schedules: [],
          };
        },
      } as unknown as RepoCell);
    }
    const scheduler = makeScheduleScheduler({
      cells,
      localBinding: () => ({ actor: { principal: { personId: "test" }, executor: null }, source: "local" }),
    });
    const start = Date.now();
    const context = {
      input: { rootDir: f.repo, schedule: (work: () => Promise<void>) => work() },
      exiting: new Set(),
      publishRuntimeEvent: async () => {
        writes++;
        return {};
      },
    } as unknown as RuntimeSpawnerContext;
    const active = Array.from({ length: 12 }, (_, index) => {
      const runtime = createActiveRuntime({
        ...tasklessSettlementRuntime(f.repo, null),
        runtimeSessionId: "worker-" + index,
        lastProgressAtMs: start,
      });
      attachActiveRuntime(context, runtime);
      return runtime;
    });
    const lag = monitorEventLoopDelay({ resolution: 5 });
    let stopped = false;
    const edge = f.startEdge("edge-one");
    lag.enable();
    const reader = (async () => {
      while (!stopped) {
        const before = performance.now();
        await read();
        if (dispatchMs.length < 100) {
          dispatchMs.push(await poll("readNodeAutoDispatchCandidates"));
          claimMs.push(await poll("readNodeAutoClaimCandidates"));
        }
        longestRead = Math.max(longestRead, performance.now() - before);
        reads++;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();
    try {
      const installed = edge.waitForEvent("installed");
      const depth = await Promise.race([pinned.promise, installed.then(() => assert.fail("backup never pinned"))]);
      const before = performance.now();
      const reconcile = scheduler.start().then(() => ({ elapsed: performance.now() - before, initialReads: started }));
      const output = async () => {
        for (let minute = 1; minute <= 15; minute++) {
          await Promise.all(
            active.map((runtime) =>
              runtime.recordProviderProgress!({ observedAtMs: start + minute * 60000, substantive: true }),
            ),
          );
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      };
      const businessWrite = f.centerRun({
        kind: "task-create",
        taskId: "task_pressure000000000000000001",
        title: "Concurrent write",
      });
      const [{ elapsed, initialReads }, receipt] = await Promise.all([reconcile, businessWrite, output(), installed]);
      slow.resolve();
      assert.equal(receipt.outcome, "applied");
      await edge.waitForWhere((event) => event.event === "applied" && event.events !== 0, "business commit applied");
      stopped = true;
      await reader;
      const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
      t.diagnostic(
        JSON.stringify({ polls: dispatchMs.length, dispatchP50: median(dispatchMs), claimP50: median(claimMs) }),
      );
      const p99 = lag.percentile(99) / 1e6;
      t.diagnostic(
        JSON.stringify({ p99, elapsed, initialReads, started, depth, walScans, writes, reads, longestRead }),
      );
      assert.equal(initialReads, 26);
      assert.equal(healthy.size, 25);
      assert.ok(started <= 27, "only the slow schedule may retry");
      assert.ok(reads > 0);
      assert.ok(lag.count > 0);
      assertPerformanceBudget(longestRead, 30000, "interactive read exceeded the 30s performance budget");
      assertPerformanceBudget(p99, 50, "event loop lag P99 exceeded the 50ms performance budget");
      assertPerformanceBudget(elapsed, 200, "slow schedule read held the sweep");
      assert.equal(depth, 0, "a pinned backup still occupies the write queue");
      assert.equal(walScans, 0, "main thread fetched WAL payloads");
      assert.ok(writes > 0 && writes <= 36, "redundant live heartbeats reached the publisher");
      for (const runtime of active) assert.equal(runtimeHandleActivity(runtime)?.outputAtMs, start + 900000);
    } finally {
      stopped = true;
      lag.disable();
      slow.resolve();
      fleetBaseBackupTrace.asyncStart.unsubscribe(sample);
      await Promise.all([reader, scheduler.close(), ...active.map(disposeActiveRuntimeObservations)]);
    }
  },
);
