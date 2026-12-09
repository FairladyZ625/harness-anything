// harness-test-tier: integration
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test(
  "runtime discovery write load keeps independent read clients within the stopgap latency envelope",
  { timeout: 300_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-read-stopgap-perf-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      daemonId = "read-stopgap-perf",
      repoId = "read-stopgap-perf",
      uid = process.getuid?.() ?? 0,
      endpoint = localUserDaemonEndpoint(userRoot, daemonId),
      executablePath = writeProviderExecutable(
        path.join(parent, "codex-stub"),
        `if (process.argv.slice(2).join(" ") === "login status") process.exit(0); process.exit(0);\n`,
      ),
      installation = {
        installationId: "installation-read-stopgap",
        kindId: "codex" as const,
        executablePath,
        // The PATH entry is gone, so the launch rediscovers: that slow discovery is the load under test.
        executableEntryPath: path.join(parent, "vanished-codex-entry"),
        version: "1.0.0",
        observedAt: "2026-09-01T00:00:00.000Z",
      };
    let discoveryCalls = 0,
      holdNextDiscovery = false,
      discoveryFinished = false,
      markDiscoveryEntered!: () => void,
      releaseDiscovery!: () => void;
    const discoveryEntered = new Promise<void>((resolve) => {
        markDiscoveryEntered = resolve;
      }),
      discoveryGate = new Promise<void>((resolve) => {
        releaseDiscovery = resolve;
      });
    initIngressRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    const host = await openDaemonHost({
        daemonId,
        userRoot,
        runtimeDiscover: async () => {
          discoveryCalls += 1;
          if (!holdNextDiscovery) return [installation];
          holdNextDiscovery = false;
          markDiscoveryEntered();
          const safetyTimer = setTimeout(releaseDiscovery, 25_000);
          safetyTimer.unref();
          try {
            await discoveryGate;
          } finally {
            clearTimeout(safetyTimer);
            discoveryFinished = true;
          }
          return [installation];
        },
        runtimeLaunch: () => ({
          pid: syntheticStoppedPid(),
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        }),
      }),
      transport = createUnixSocketTransportServer({
        daemonId,
        socketPath: endpoint,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
      }),
      readCalls = [
        ["workspaceSummary", "repo.workspace.summary.read", { repo: { repoId } }],
        ["guiTaskList", "repo.tasks.list", { repo: { repoId }, payload: { limit: 1 } }],
        [
          "legacyTaskList",
          "repo.task.read",
          { repo: { repoId }, payload: { action: { kind: "task-list", limit: 1 } } },
        ],
        ["decisionList", "repo.task.read", { repo: { repoId }, payload: { action: { kind: "decision-list" } } }],
        ["factTypeList", "repo.task.read", { repo: { repoId }, payload: { action: { kind: "fact-type-list" } } }],
        ["relationList", "repo.task.read", { repo: { repoId }, payload: { action: { kind: "relation-list" } } }],
      ] as const;
    await transport.start();
    try {
      await host.attachmentsSettled();
      await request("daemon.runtimeInstance.create", {
        payload: {
          instanceId: "read-stopgap-codex",
          name: "Read stopgap Codex",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["gpt-stopgap"],
          authMode: "subscription",
        },
      });
      const projectAccess = await request("repo.settings.update", {
        repo: { repoId },
        payload: {
          runtimeAllowedInstances: ["read-stopgap-codex"],
          expectedVersion: 1,
          idempotencyKey: "allow-read-stopgap-codex",
        },
      });
      assert.equal(projectAccess.outcome, "applied", JSON.stringify(projectAccess));
      await host.settleMaterialization(repoId, "read-stopgap-settings");
      const idle = await measure(readCalls, 20),
        callsBeforeSpawn = discoveryCalls;
      holdNextDiscovery = true;
      const spawn = requestDaemonJsonRpcAt(
        endpoint,
        "repo.agentRuntime.spawn",
        {
          repo: { repoId },
          payload: {
            runtimeInstanceId: "read-stopgap-codex",
            cwd: { scope: "repo-root" },
            prompt: "Measure the async discovery boundary.",
            taskId: null,
            dispatchKey: "read-stopgap-load",
          },
        },
        2_000,
        30_000,
      );
      await discoveryEntered;
      assert.equal(discoveryCalls, callsBeforeSpawn + 1);
      const loaded = await measure(readCalls, 50),
        readsCompletedDuringDiscovery = !discoveryFinished,
        settlementStartedAt = performance.now();
      releaseDiscovery();
      const spawned = await spawn;
      await host.settleMaterialization(repoId, "read-stopgap-spawn");
      const writeSettlementMs = performance.now() - settlementStartedAt,
        metrics = Object.fromEntries(
          readCalls.map(([name]) => [
            name,
            {
              idle: distribution(idle[name]),
              loaded: distribution(loaded[name]),
            },
          ]),
        ) as Record<string, { idle: Distribution; loaded: Distribution }>;
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
      assert.equal(
        readsCompletedDuringDiscovery,
        true,
        "independent read surfaces must complete while runtime discovery is still in flight",
      );
      for (const [name, metric] of Object.entries(metrics))
        assert.equal(
          metric.loaded.p95 <= Math.max(writeSettlementMs, Math.max(1, metric.idle.p95) * 4),
          true,
          `${name}: ${JSON.stringify({ ...metric, writeSettlementMs })}`,
        );
      t.diagnostic(`read-stopgap-metrics=${JSON.stringify({ metrics, writeSettlementMs })}`);
    } finally {
      await transport.stop();
      await host.close();
      removeTempRepository(parent);
    }

    async function request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
      return requestDaemonJsonRpcAt(endpoint, method, params, 2_000, 5_000);
    }
    async function measure(
      calls: typeof readCalls,
      samples: number,
    ): Promise<Record<(typeof readCalls)[number][0], number[]>> {
      const values = Object.fromEntries(calls.map(([name]) => [name, []])) as Record<
        (typeof readCalls)[number][0],
        number[]
      >;
      for (let sample = 0; sample < samples; sample += 1)
        for (const [name, method, params] of calls) {
          const startedAt = performance.now();
          await request(method, params);
          // Microsecond precision, not whole milliseconds: see read-socket-probe-worker.ts.
          values[name].push(Math.round((performance.now() - startedAt) * 1000) / 1000);
        }
      return values;
    }
  },
);

test(
  "WAL Git materialization leaves an independent socket client within the isolation envelope",
  { timeout: 300_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rw-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      daemonId = "read-materialization-perf",
      repoId = "read-materialization-perf",
      uid = process.getuid?.() ?? 0,
      endpoint = localUserDaemonEndpoint(userRoot, daemonId),
      priorFlushEvents = process.env.HARNESS_WAL_FLUSH_EVENTS,
      priorFlushMs = process.env.HARNESS_WAL_FLUSH_MS,
      priorAdaptive = process.env.HARNESS_WAL_FLUSH_ADAPTIVE;
    process.env.HARNESS_WAL_FLUSH_EVENTS = "64";
    process.env.HARNESS_WAL_FLUSH_MS = "60000";
    process.env.HARNESS_WAL_FLUSH_ADAPTIVE = "false";
    initIngressRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    const host = await openDaemonHost({ daemonId, userRoot }),
      transport = createUnixSocketTransportServer({
        daemonId,
        socketPath: endpoint,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
      });
    await transport.start();
    try {
      await host.attachmentsSettled();
      for (let index = 0; index < 32; index += 1) {
        const seeded = await request("repo.task.create", {
          repo: { repoId },
          payload: { title: `Materialization seed ${index}`, presetId: "standard-task" },
        });
        assert.equal(seeded.outcome, "applied", JSON.stringify(seeded));
      }
      process.env.HARNESS_WAL_FLUSH_EVENTS = "1";
      const loadedProbe = socketProbe(endpoint, repoId, 120, 2);
      await loadedProbe.ready;
      const triggered = await request("repo.task.create", {
        repo: { repoId },
        payload: { title: "Materialization trigger", presetId: "standard-task" },
      });
      assert.equal(triggered.outcome, "applied", JSON.stringify(triggered));
      const loaded = await loadedProbe.result;
      await host.settleMaterialization(repoId, "read-isolation-probe");
      const walSegment = path.join(root, ".harness/wal/seg-000000.log");
      await eventually(() => !existsSync(walSegment) || statSync(walSegment).size === 0);
      assert.deepEqual(Object.keys(loaded).sort(), [
        "decisionList",
        "factTypeList",
        "guiTaskList",
        "legacyTaskList",
        "relationList",
        "workspaceSummary",
      ]);
      for (const samples of Object.values(loaded)) assert.equal(samples.length, 120);
      assert.equal(!existsSync(walSegment) || statSync(walSegment).size === 0, true);
      t.diagnostic("all six independent read surfaces completed 120 requests while WAL materialization converged");
    } finally {
      await transport.stop();
      await host.close();
      restoreEnv("HARNESS_WAL_FLUSH_EVENTS", priorFlushEvents);
      restoreEnv("HARNESS_WAL_FLUSH_MS", priorFlushMs);
      restoreEnv("HARNESS_WAL_FLUSH_ADAPTIVE", priorAdaptive);
      removeTempRepository(parent);
    }

    async function request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
      return requestDaemonJsonRpcAt(endpoint, method, params, 2_000, 30_000);
    }
  },
);

test(
  "sustained RepoWriterCell writes keep completed-cut reads within strict CH3 p95",
  { timeout: 300_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rw-sustained-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      daemonId = "read-sustained-write-perf",
      repoId = "read-sustained-write-perf",
      uid = process.getuid?.() ?? 0,
      endpoint = localUserDaemonEndpoint(userRoot, daemonId),
      priorFlushEvents = process.env.HARNESS_WAL_FLUSH_EVENTS,
      priorFlushMs = process.env.HARNESS_WAL_FLUSH_MS,
      priorAdaptive = process.env.HARNESS_WAL_FLUSH_ADAPTIVE;
    process.env.HARNESS_WAL_FLUSH_EVENTS = "64";
    process.env.HARNESS_WAL_FLUSH_MS = "60000";
    process.env.HARNESS_WAL_FLUSH_ADAPTIVE = "false";
    initIngressRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    const host = await openDaemonHost({ daemonId, userRoot }),
      transport = createUnixSocketTransportServer({
        daemonId,
        socketPath: endpoint,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
      });
    await transport.start();
    try {
      await host.attachmentsSettled();
      const idleProbe = socketProbe(endpoint, repoId, 60, 2);
      await idleProbe.ready;
      const idle = await idleProbe.result,
        loadedProbe = socketProbe(endpoint, repoId, 300, 2);
      await loadedProbe.ready;
      const writeBurstStartedAt = performance.now(),
        writes = Array.from({ length: 24 }, (_, index) =>
          requestDaemonJsonRpcAt(
            endpoint,
            "repo.task.create",
            {
              repo: { repoId },
              payload: { title: `Sustained writer ${index}`, presetId: "standard-task" },
            },
            2_000,
            30_000,
          ),
        ),
        writeBurst = Promise.all(writes).then((resolved) => ({
          receipts: resolved,
          durationMs: performance.now() - writeBurstStartedAt,
        })),
        [loaded, { receipts, durationMs: writeBurstMs }] = await Promise.all([loadedProbe.result, writeBurst]);
      for (const receipt of receipts) assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      await host.settleMaterialization(repoId, "strict-ch3-probe");
      const metrics = Object.fromEntries(
        Object.keys(idle).map((name) => [
          name,
          { idle: distribution(idle[name]!), loaded: distribution(loaded[name]!) },
        ]),
      ) as Record<string, { idle: Distribution; loaded: Distribution }>;
      // Compare loaded read p95 against the live runner's idle baseline and concurrent 24-write burst
      // duration rather than a fixed millisecond floor, scaling with 2-vCPU CI contention while still
      // failing if completed-cut reads serialize behind the RepoWriterCell write queue.
      for (const [name, metric] of Object.entries(metrics))
        assert.equal(
          metric.loaded.p95 <= Math.max(writeBurstMs * 0.25, Math.max(1, metric.idle.p95) * 4),
          true,
          `${name}: ${JSON.stringify({ ...metric, writeBurstMs })}`,
        );
      t.diagnostic(`read-sustained-write-metrics=${JSON.stringify({ metrics, writeBurstMs })}`);
    } finally {
      await transport.stop();
      await host.close();
      restoreEnv("HARNESS_WAL_FLUSH_EVENTS", priorFlushEvents);
      restoreEnv("HARNESS_WAL_FLUSH_MS", priorFlushMs);
      restoreEnv("HARNESS_WAL_FLUSH_ADAPTIVE", priorAdaptive);
      removeTempRepository(parent);
    }
  },
);

interface Distribution {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

function distribution(values: readonly number[]): Distribution {
  const sorted = [...values].sort((left, right) => left - right),
    percentile = (ratio: number) => sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)] ?? 0;
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) ?? 0 };
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (;;) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function socketProbe(
  endpoint: string,
  repoId: string,
  samples: number,
  intervalMs: number,
): {
  readonly ready: Promise<void>;
  readonly result: Promise<Record<string, number[]>>;
} {
  const worker = new Worker(new URL("./fixtures/read-socket-probe-worker.ts", import.meta.url), {
    execArgv: process.execArgv.filter(
      (argument) => argument === "--experimental-strip-types" || argument === "--enable-source-maps",
    ),
    workerData: { endpoint, repoId, samples, intervalMs },
  });
  let signalReady!: () => void, accept!: (values: Record<string, number[]>) => void, reject!: (error: Error) => void;
  const ready = new Promise<void>((resolve) => {
      signalReady = resolve;
    }),
    result = new Promise<Record<string, number[]>>((resolve, rejectResult) => {
      accept = resolve;
      reject = rejectResult;
    });
  worker.on("message", (message: unknown) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const record = message as Record<string, unknown>;
    if (record.ready === true) signalReady();
    else if (record.ok === true) accept(record.values as Record<string, number[]>);
    else if (record.ok === false) reject(new Error(String(record.error)));
  });
  worker.once("error", reject);
  worker.once("exit", (code) => {
    if (code !== 0) reject(new Error(`read socket probe worker exited ${code}`));
  });
  return { ready, result };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
