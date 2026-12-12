// harness-test-tier: integration
import { assertPerformanceBudget } from "../../../tools/fixtures/performance-budget.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { policyTestCenter, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { openWriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";
import { dispatchStreamPath, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { openBootstrappedRepoCell } from "./repo-settings.fixture.ts";
import { actor, initRepo } from "./task-surface.fixtures.ts";
import { probedOrchestrationHost } from "./fixtures/orchestration-probe.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test(
  "ordinary writes remain available while an active runtime workspace continuously changes thousands of files",
  { timeout: 300_000 },
  async (t) => {
    // Scoped acceptance: <= 4,000 files, continuous churn, machine CPU idle >= 20%,
    // and ordinary-write p95 <= 500 ms. Enable the measured Linux run explicitly;
    // nightly runs also enforce the single-write budget.
    const measureP95 = process.env.FLEET_STRESS_WORKSPACE_P95 === "1",
      fileCount = Number(process.env.FLEET_STRESS_WORKSPACE_FILES ?? 2_000),
      parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-writer-queue-depth-"))),
      repoId = workspaceId("writer-queue-depth"),
      stateRoot = path.join(parent, "writer-epochs"),
      releasePath = path.join(parent, "release-provider"),
      readyPath = path.join(parent, "provider-ready"),
      providerFinished = path.join(parent, "provider-finished"),
      watcherReady = path.join(parent, "watcher-ready"),
      executablePath = writeProviderExecutable(
        path.join(parent, "provider.mjs"),
        `import fs from "node:fs";
      fs.writeFileSync(${JSON.stringify(readyPath)}, "ready");
      await new Promise(resolve => { const watcher = fs.watch(${JSON.stringify(parent)}, () => {
        if (fs.existsSync(${JSON.stringify(releasePath)})) { watcher.close(); resolve(); }
      }); if (fs.existsSync(${JSON.stringify(releasePath)})) { watcher.close(); resolve(); } });
      fs.writeFileSync(${JSON.stringify(providerFinished)}, "finished");
` +
          'console.log(JSON.stringify({ type: "thread.started", thread_id: "queue-depth-session" }));\n' +
          'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));\n',
      ),
      definition = {
        schema: "agent-definition-snapshot/v1" as const,
        configVersion: 1 as const,
        instanceId: "codex-queue-depth",
        installationId: "installation-queue-depth",
        kindId: "codex" as const,
        providerId: "openai",
        model: "codex-model",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription" as const,
      },
      installation = {
        installationId: definition.installationId,
        kindId: definition.kindId,
        executablePath,
        version: "1.0.0",
        observedAt: "2026-09-20T00:00:00.000Z",
      },
      instance = {
        schemaVersion: 2 as const,
        instanceId: definition.instanceId,
        name: "Queue Depth Runtime",
        kindId: definition.kindId,
        installationId: installation.installationId,
        providerId: definition.providerId,
        models: [definition.model],
        defaultModel: definition.model,
        enabled: true,
        permissionMode: "workspace-write" as const,
        codex: {},
        authMode: "subscription" as const,
        authState: "configured" as const,
        authReadiness: { status: "ready" as const, code: null, hint: null },
        isolationState: "enforced" as const,
      };
    let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined;
    let churn: Worker | undefined;
    const stopChurn = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2)),
      shutdownGate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 6)),
      maxWriteMs = process.platform === "win32" ? 30_000 : 3_000;
    try {
      const rawRepoRoot = path.join(parent, "repo");
      mkdirSync(rawRepoRoot);
      const repoRoot = realpathSync.native(rawRepoRoot);
      mkdirSync(path.join(repoRoot, "workspace-churn"));
      const rootDir = canonicalRoot(repoRoot);
      initRepo(rootDir);
      const authority = openPersistentWriterEpoch({ stateRoot, holderId: "writer-queue-depth" }),
        lease = authority.acquire(repoId),
        fence = {
          schema: "harness-writer-epoch-fence/v1" as const,
          stateRoot,
          repoId,
          epoch: lease.epoch,
          holderId: lease.holderId,
        };
      authority.close();
      await (
        await openBootstrappedRepoCell({
          repoId,
          rootDir,
          ownerId: "writer-queue-depth-seed",
          runtimeInstances: () => [instance],
          defaultWriterEpochFence: fence,
        })
      ).close();
      const runtimeExited = deferred<void>(),
        publishedQueueDepths: (number | null)[] = [];
      let workspaceWatchRegistrations = 0;
      // The watcher must not be installed in the writer thread, even if the workspace churns.
      const preload = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import threads, { parentPort, workerData } from "node:worker_threads";
const canonicalize = (target) => {
  if (typeof target !== "string" && !(target instanceof URL)) return String(target ?? "");
  try {
    return fs.realpathSync.native(String(target));
  } catch {
    return String(target);
  }
};
if (workerData?.shutdownGate && canonicalize(workerData?.cwd) !== ${JSON.stringify(repoRoot)}) {
  Atomics.store(new Int32Array(workerData.shutdownGate), 2, 1);
  const NativeWorker = threads.Worker;
  threads.Worker = class extends NativeWorker {
    constructor(url, options = {}) {
      const isMonitor = canonicalize(options.workerData?.cwd) === ${JSON.stringify(repoRoot)};
      if (isMonitor) Atomics.store(new Int32Array(workerData.shutdownGate), 3, 1);
      super(url, options);
      if (isMonitor) {
        const gate = new Int32Array(workerData.shutdownGate), post = this.postMessage.bind(this);
        this.once("exit", () => {
          Atomics.store(gate, 4, Math.round(performance.now()));
          Atomics.store(gate, 5, Atomics.load(new Int32Array(workerData.stopChurn), 1));
        });
        this.postMessage = (message, ...args) => {
          if (message !== "close") return post(message, ...args);
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
          void Promise.resolve(Atomics.waitAsync(gate, 1, 0).value).then(() => post(message, ...args));
        };
      }
    }
  };
  syncBuiltinESMExports();
}
const nativeWatch = fs.watch;
fs.watch = function(target, options, listener) {
  const watcher = nativeWatch.call(this, target, options, listener);
  if (canonicalize(target) === ${JSON.stringify(repoRoot)} && (options?.recursive || process.platform === "linux")) {
    if (canonicalize(workerData?.cwd) === ${JSON.stringify(repoRoot)}) fs.writeFileSync(${JSON.stringify(watcherReady)}, "ready");
    else parentPort.postMessage({ schema: "test-recursive-workspace-watch" });
  }
  return watcher;
};
syncBuiltinESMExports();
`;
      const binding = withPolicyGroup(
        { actor, source: "local" as const, writerEpoch: fence.epoch, writerEpochFence: fence },
        "contributor",
      );
      supervisor = await openWriterSupervisor(
        {
          repoId,
          rootDir,
          ownerId: "writer-queue-depth",
          authorizationCenter: policyTestCenter,
          defaultWriterEpochFence: fence,
          identitySession: async () => binding.identityAuthorization.session,
          runtimeInstances: () => [instance],
          prepareRuntimeLaunch: async (_instanceId, request) => ({
            definition,
            installation,
            executablePath,
            args: ["exec", "--json", "--model", definition.model, "-"],
            env: process.env,
            cwd: request.cwd,
            prompt: request.prompt,
          }),
          onRuntimeOutcome: (event) => {
            if (event.type === "runtime_session_outcome_observed") runtimeExited.resolve();
          },
        },
        {
          onPublishedStatus: (status) => publishedQueueDepths.push(status.queueDepth),
          connectHost: probedOrchestrationHost((options) => ({
            ...options,
            workerData: { ...options.workerData, shutdownGate: shutdownGate.buffer, stopChurn: stopChurn.buffer },
            execArgv: [...(options.execArgv ?? []), "--import", `data:text/javascript,${encodeURIComponent(preload)}`],
          })),
          createWorker: (url, options) => {
            const worker = new Worker(url, {
              ...options,
              workerData: { ...options.workerData, shutdownGate: shutdownGate.buffer, stopChurn: stopChurn.buffer },
              execArgv: [...options.execArgv, "--import", `data:text/javascript,${encodeURIComponent(preload)}`],
            });
            worker.on("message", (message: { schema?: string }) => {
              if (message.schema === "test-recursive-workspace-watch") workspaceWatchRegistrations += 1;
            });
            return worker;
          },
        },
      );
      const spawned = await supervisor.request<{ readonly runtimeSessionId: string; readonly dispatchId: string }>(
        "spawnRuntime",
        {
          runtimeInstanceId: instance.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Finish immediately",
          taskId: null,
          dispatchKey: "writer-queue-depth",
        },
        binding,
      );
      assert.equal(typeof spawned.runtimeSessionId, "string");
      await waitForFile(readyPath, t.signal);
      await waitForFile(watcherReady, t.signal);
      assert.equal(workspaceWatchRegistrations, 0, "the writer must not recursively watch the workspace");
      publishedQueueDepths.length = 0;
      churn = new Worker(
        `const fs = require("node:fs");
         const path = require("node:path");
         const { parentPort, workerData } = require("node:worker_threads");
         const stop = new Int32Array(workerData.stop);
         for (let i = 0; i < workerData.files; i++) fs.writeFileSync(path.join(workerData.dir, "file-" + i), "created");
         parentPort.postMessage({ ready: true });
         let writes = 0;
         while (Atomics.load(stop, 0) === 0 && writes < workerData.limit) {
           fs.writeFileSync(path.join(workerData.dir, "file-" + (writes % workerData.files)), "changed");
           writes++;
           Atomics.store(stop, 1, writes);
         }
         parentPort.postMessage({ writes, limitReached: writes === workerData.limit });`,
        {
          eval: true,
          workerData: {
            dir: path.join(repoRoot, "workspace-churn"),
            files: fileCount,
            stop: stopChurn.buffer,
            limit: 1_000_000,
          },
        },
      );
      let churnWrites = 0,
        churnLimitReached = false;
      const ready = new Promise<void>((resolve, reject) => {
        churn!.on("message", (message: { ready?: boolean; writes?: number; limitReached?: boolean }) => {
          if (message.ready) resolve();
          if (typeof message.writes === "number") churnWrites = message.writes;
          if (message.limitReached) churnLimitReached = true;
        });
        churn!.once("error", reject);
      });
      const churnExited = new Promise<void>((resolve, reject) => {
        churn!.once("error", reject);
        churn!.once("exit", (code) =>
          code === 0 ? resolve() : reject(new Error(`churn worker exited ${String(code)}`)),
        );
      });
      void churnExited.catch(() => {});
      await ready;
      await waitForWorkspaceProgress(repoRoot, spawned.dispatchId, t.signal);
      const writeStarted = performance.now(),
        receipt = await supervisor.request<{ readonly outcome: string }>(
          "run",
          { action: { kind: "task-create", taskId: "task_workspace_burst", title: "Write during workspace churn" } },
          binding,
        ),
        writeMs = Math.round(performance.now() - writeStarted);
      t.diagnostic(`initialTaskCreateMs=${writeMs} workspaceFiles=${fileCount}`);
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assertPerformanceBudget(writeMs, maxWriteMs, `ordinary write during workspace churn took ${String(writeMs)} ms`);
      if (measureP95) {
        assert.ok(fileCount > 0 && fileCount <= 4_000, "p95 acceptance requires at most 4,000 files");
        assert.equal(process.platform, "linux", "CPU idle measurement uses Linux /proc/stat");
        const samples: {
          elapsedMs: number;
          idleBefore: number;
          totalBefore: number;
          idleAfter: number;
          totalAfter: number;
          churnBefore: number;
          churnAfter: number;
        }[] = [];
        for (let index = 0; index < 40; index++) {
          const cpuBefore = cpuTicks(),
            churnBefore = Atomics.load(stopChurn, 1),
            start = performance.now();
          const sampleReceipt = await supervisor.request<{ readonly outcome: string }>(
            "run",
            {
              action: {
                kind: "task-create",
                taskId: `task_workspace_p95_${index}`,
                title: "Measured workspace churn write",
              },
            },
            binding,
          );
          const elapsedMs = performance.now() - start,
            churnAfter = Atomics.load(stopChurn, 1),
            cpuAfter = cpuTicks();
          samples.push({
            elapsedMs,
            idleBefore: cpuBefore.idle,
            totalBefore: cpuBefore.total,
            idleAfter: cpuAfter.idle,
            totalAfter: cpuAfter.total,
            churnBefore,
            churnAfter,
          });
          assert.equal(sampleReceipt.outcome, "applied", JSON.stringify(sampleReceipt));
        }
        const sorted = samples.map((sample) => sample.elapsedMs).sort((a, b) => a - b),
          p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!,
          idle = samples.map(
            (sample) => (100 * (sample.idleAfter - sample.idleBefore)) / (sample.totalAfter - sample.totalBefore),
          ),
          durationMs = samples.reduce((sum, sample) => sum + sample.elapsedMs, 0),
          changes = samples.reduce((sum, sample) => sum + sample.churnAfter - sample.churnBefore, 0);
        t.diagnostic(`p95Samples=${JSON.stringify(samples)}`);
        t.diagnostic(
          `p95Summary=${JSON.stringify({ fileCount, sampleCount: samples.length, p95Ms: p95, minIdlePercent: Math.min(...idle), changes, durationMs, changesPerSecond: (changes * 1000) / durationMs })}`,
        );
        assert.ok(
          samples.every((sample) => sample.churnAfter > sample.churnBefore),
          "churn must continue during each measured write",
        );
        assert.ok(
          idle.every((value) => value >= 20),
          "CPU idle below 20%: acceptance measurement is inconclusive",
        );
        assertPerformanceBudget(p95, 500, `ordinary write p95 was ${String(p95)} ms`, true, measureP95);
      }
      writeFileSync(releasePath, "release");
      await Atomics.waitAsync(shutdownGate, 0, 0, 20_000).value;
      t.diagnostic(
        `shutdownGate=${Array.from(shutdownGate).join(",")} providerFinished=${String(existsSync(providerFinished))}`,
      );
      assert.equal(Atomics.load(shutdownGate, 0), 1, "monitor shutdown must be requested and deliberately held open");
      const beforeExitWrite = Atomics.load(stopChurn, 1),
        exitWriteStarted = performance.now();
      const exitReceipt = await supervisor.request<{ readonly outcome: string }>(
        "run",
        { action: { kind: "task-create", taskId: "task_during_monitor_close", title: "Write during monitor close" } },
        binding,
      );
      const exitWriteMs = Math.round(performance.now() - exitWriteStarted);
      assert.equal(exitReceipt.outcome, "applied", JSON.stringify(exitReceipt));
      assertPerformanceBudget(
        exitWriteMs,
        maxWriteMs,
        `ordinary write during monitor shutdown took ${String(exitWriteMs)} ms`,
      );
      assert.ok(Atomics.load(stopChurn, 1) > beforeExitWrite, "workspace changes continued during the exit write");
      const writesAtShutdown = Atomics.load(stopChurn, 1),
        shutdownReleasedAt = performance.now();
      Atomics.store(shutdownGate, 1, 1);
      Atomics.notify(shutdownGate, 1);
      await runtimeExited.promise;
      const monitorExitMs = Math.round(Atomics.load(shutdownGate, 4) - shutdownReleasedAt),
        outcomeMs = Math.round(performance.now() - shutdownReleasedAt),
        writesAtMonitorExit = Atomics.load(shutdownGate, 5);
      Atomics.store(stopChurn, 0, 1);
      await churnExited;
      const maxQueueDepth = Math.max(0, ...publishedQueueDepths.filter((depth): depth is number => depth !== null));
      t.diagnostic(
        `workspaceFiles=${fileCount} churnWrites=${churnWrites} maxQueueDepth=${maxQueueDepth} taskCreateMs=${writeMs} exitTaskCreateMs=${exitWriteMs} maxWriteMs=${maxWriteMs}`,
      );
      assert.ok(churnWrites > 0, "changes continued while the ordinary write ran");
      assert.equal(churnLimitReached, false, "the bounded churn must still be active during the ordinary write");
      assert.ok(maxQueueDepth <= 3, `workspace churn left ${String(maxQueueDepth)} queued writes`);
      t.diagnostic(
        `shutdownToMonitorExitMs=${monitorExitMs} shutdownToOutcomeMs=${outcomeMs} writesAtShutdown=${writesAtShutdown} writesAtExit=${writesAtMonitorExit}`,
      );
      assert.ok(
        writesAtMonitorExit > writesAtShutdown || churnWrites > writesAtShutdown,
        "workspace changes continued through monitor shutdown",
      );
      assertPerformanceBudget(monitorExitMs, 1_000, `monitor shutdown took ${String(monitorExitMs)} ms`, true);
    } finally {
      Atomics.store(shutdownGate, 1, 1);
      Atomics.notify(shutdownGate, 1);
      Atomics.store(stopChurn, 0, 1);
      await churn?.terminate();
      writeFileSync(releasePath, "release");
      await supervisor?.close();
      removeTempRepository(parent);
    }
  },
);

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((settle) => (resolve = settle)), resolve };
}

function waitForFile(file: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (existsSync(file)) {
      resolve();
      return;
    }
    if (signal?.aborted) {
      reject(signal.reason ?? new Error(`Aborted while waiting for ${file}`));
      return;
    }
    const onAbort = () => {
      watcher.close();
      reject(signal?.reason ?? new Error(`Aborted while waiting for ${file}`));
    };
    const watcher = watch(path.dirname(file), () => {
      if (existsSync(file)) {
        signal?.removeEventListener("abort", onAbort);
        watcher.close();
        resolve();
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (existsSync(file)) {
      signal?.removeEventListener("abort", onAbort);
      watcher.close();
      resolve();
    }
  });
}

function waitForWorkspaceProgress(rootDir: string, dispatchId: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted while waiting for workspace progress"));
      return;
    }
    const onAbort = () => {
      watcher.close();
      reject(signal?.reason ?? new Error("Aborted while waiting for workspace progress"));
    };
    const check = () => {
      if (readDispatchStream(rootDir, dispatchId)?.records.some((record) => record.kind === "workspace_activity")) {
        signal?.removeEventListener("abort", onAbort);
        watcher.close();
        resolve();
      }
    };
    const watcher = watch(path.dirname(dispatchStreamPath(rootDir, dispatchId)), check);
    signal?.addEventListener("abort", onAbort, { once: true });
    check();
  });
}

// Linux aggregate machine CPU counters; guest time is already included in user/nice.
function cpuTicks(): { idle: number; total: number } {
  const fields = readFileSync("/proc/stat", "utf8").split("\n", 1)[0]!.trim().split(/\s+/).slice(1, 9).map(Number);
  return { idle: fields[3]!, total: fields.reduce((sum, value) => sum + value, 0) };
}
