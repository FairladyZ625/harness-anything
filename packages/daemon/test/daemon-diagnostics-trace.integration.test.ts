// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { openDaemonDiagnostics } from "../src/daemon-host/daemon-diagnostics.ts";
import { withDaemonObservation } from "../src/daemon-host/daemon-operation.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { daemonDiagnosticsEndpoint, localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import type { DaemonHost } from "../src/daemon-host/daemon-host.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

async function until<T>(read: () => Promise<T | null>): Promise<T> {
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test(
  "diagnostics worker aggregates per-method latency, nodes and writer queue depth",
  { timeout: 20_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-diag-trace-")),
      endpoint = localUserDaemonEndpoint(root, "diagnostics-trace");
    try {
      const diagnostics = await openDaemonDiagnostics({
        userRoot: root,
        daemonId: "diagnostics-trace",
        endpoint,
        heartbeatMs: 20,
        metricsIntervalMs: 200,
        writeQueues: () => [{ repoId: "repo-a", queueDepth: 3 }],
      });
      const transport = createUnixSocketTransportServer({
        daemonId: "diagnostics-trace",
        socketPath: endpoint,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({
            operationObserver: diagnostics.observer,
            host: {
              status: () => ({ daemonId: "diagnostics-trace", pid: process.pid, repos: [], summary: "fixture" }),
            } as unknown as DaemonHost,
            build: { loadedBuildId: null, commit: null, builtAt: null },
            authContext,
            emit,
          }),
      });
      await withDaemonObservation(diagnostics.observer, () => transport.start());
      try {
        for (let index = 0; index < 3; index += 1)
          await requestDaemonJsonRpcAt(endpoint, "daemon.status", {}, 500, 2_000);
        const snapshot = await until(() => {
          return requestDaemonJsonRpcAt(daemonDiagnosticsEndpoint(endpoint), "daemon.status", {}, 500, 2_000).then(
            (value) => {
              const trace = value.trace as Record<string, unknown> | undefined;
              const byMethod = Array.isArray(trace?.byMethod) ? (trace!.byMethod as Record<string, unknown>[]) : [];
              return byMethod.some((row) => row.method === "daemon.status" && Number(row.count) >= 3) ? value : null;
            },
          );
        });
        const trace = snapshot.trace as Record<string, unknown>;
        const method = (trace.byMethod as Record<string, unknown>[]).find((row) => row.method === "daemon.status")!;
        assert.ok(Number(method.p99Ms) >= 0);
        const nodes = trace.byNode as Record<string, unknown>[];
        assert.equal(nodes[0]!.nodeId, "local");
        assert.ok(Number(nodes[0]!.requests) >= 3);
        const queues = trace.writeQueues as Record<string, unknown>[];
        assert.equal(queues[0]!.repoId, "repo-a");
        assert.equal(queues[0]!.queueDepth, 3);
        const firstAge = Number(queues[0]!.ageMs);
        assert.ok(firstAge >= 0);
        const aged = await until(async () => {
          const value = await requestDaemonJsonRpcAt(
            daemonDiagnosticsEndpoint(endpoint),
            "daemon.status",
            {},
            500,
            2_000,
          );
          const rows = (value.trace as Record<string, unknown>).writeQueues as Record<string, unknown>[];
          return rows.length > 0 && Number(rows[0]!.ageMs) >= 100 ? Number(rows[0]!.ageMs) : null;
        });
        assert.ok(aged >= 100, `queue age ${firstAge} -> ${aged}`);
        assert.equal(trace.slowThresholdMs, 1_000);
        assert.ok(Number((trace.requestsPerSecond as Record<string, unknown>).last60s) >= 0);
        assert.deepEqual(snapshot.inFlight, []);
        const stall = await until(async () => {
          // Deliberate 60 ms main-thread block: the stall is the fixture stimulus under test, not a
          // wall-clock wait for the product. Atomics.wait blocks without a spinning clock read.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
          const observed = Date.now(),
            arrival = diagnostics.frameArrivalAt(observed),
            adjusted = observed - arrival;
          return adjusted >= 20 ? adjusted : null;
        });
        assert.ok(stall >= 20, `measured stall ${stall}ms`);
      } finally {
        await transport.stop();
        await diagnostics.close();
      }
    } finally {
      removeTempRepository(root);
    }
  },
);

async function spawnAndWaitExit(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker("setImmediate(() => {});", { eval: true, name });
    worker.once("error", reject);
    worker.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`ephemeral worker ${name} exited ${code}`)),
    );
  });
}

test(
  "diagnostics metrics carry windowed cpuUsage, bounded workerChurn and prune detached writeQueues",
  { timeout: 30_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-diag-cpu-churn-")),
      endpoint = localUserDaemonEndpoint(root, "diagnostics-cpu-churn");
    let attachedRepos = ["repo-a", "repo-b"];
    try {
      // Burn a measured CPU burst BEFORE openDaemonDiagnostics so we verify the first sample
      // does not attribute prior process CPU time into the initial diagnostics window.
      const preBurn = process.cpuUsage();
      const preStart = process.hrtime.bigint();
      while (process.hrtime.bigint() - preStart < 300_000_000n) {
        Math.sqrt(12345.6789);
      }
      const burnedBeforeOpen = process.cpuUsage(preBurn);

      const diagnostics = await openDaemonDiagnostics({
        userRoot: root,
        daemonId: "diagnostics-cpu-churn",
        endpoint,
        heartbeatMs: 20,
        metricsIntervalMs: 80,
        writeQueues: () => attachedRepos.map((repoId) => ({ repoId, queueDepth: 1 })),
      });
      try {
        type CpuUsageMetric = { userUs: number; systemUs: number; wallUs: number; cpuPct: number };
        type RoleChurn = { spawnCount: number; exitCount: number; activeCount: number };
        type WorkerChurnMetric = {
          spawnCount: number;
          exitCount: number;
          activeCount: number;
          byRole: Record<string, RoleChurn>;
        };
        type MetricsPayload = {
          sampledAt: string;
          cpuUsage?: CpuUsageMetric;
          workerChurn?: WorkerChurnMetric;
        };

        const firstSnapshot = await until(async () => {
          const value = await requestDaemonJsonRpcAt(
            daemonDiagnosticsEndpoint(endpoint),
            "daemon.status",
            {},
            500,
            2_000,
          );
          return value.metrics !== null && value.metrics !== undefined ? value : null;
        });
        const firstMetrics = firstSnapshot.metrics as MetricsPayload;
        assert.ok(firstMetrics.cpuUsage, "metrics.cpuUsage must be present");
        assert.ok(firstMetrics.workerChurn, "metrics.workerChurn must be present");
        const firstCpu = firstMetrics.cpuUsage;
        assert.ok(Number.isFinite(firstCpu.userUs) && firstCpu.userUs >= 0);
        assert.ok(Number.isFinite(firstCpu.systemUs) && firstCpu.systemUs >= 0);
        assert.ok(Number.isFinite(firstCpu.wallUs) && firstCpu.wallUs >= 0);
        assert.ok(Number.isFinite(firstCpu.cpuPct) && firstCpu.cpuPct >= 0);
        assert.equal(
          firstCpu.cpuPct,
          firstCpu.wallUs > 0 ? (100 * (firstCpu.userUs + firstCpu.systemUs)) / firstCpu.wallUs : 0,
        );
        // The pre-openDaemonDiagnostics CPU burst must not appear in the first window.
        assert.ok(
          firstCpu.userUs < burnedBeforeOpen.user,
          `prior CPU (${burnedBeforeOpen.user}us) leaked into initial window: ${JSON.stringify(firstCpu)}`,
        );

        await spawnAndWaitExit("fleet-mirror-mat");
        await spawnAndWaitExit("fleet-mirror-mat");
        await spawnAndWaitExit("replica-obj-gc");
        // Detach repo-b so the next metrics snapshot drops it from trace.writeQueues.
        attachedRepos = ["repo-a"];

        const secondSnapshot = await until(async () => {
          const value = await requestDaemonJsonRpcAt(
            daemonDiagnosticsEndpoint(endpoint),
            "daemon.status",
            {},
            500,
            2_000,
          );
          const m = value.metrics as MetricsPayload | null;
          const queues = (value.trace as Record<string, unknown> | undefined)?.writeQueues as
            | { repoId: string }[]
            | undefined;
          if (
            !m ||
            m.sampledAt === firstMetrics.sampledAt ||
            !m.cpuUsage ||
            (m.workerChurn?.byRole?.["fleet-mirror-mat"]?.exitCount ?? 0) < 2 ||
            (m.workerChurn?.byRole?.["replica-obj-gc"]?.exitCount ?? 0) < 1 ||
            queues?.some((row) => row.repoId === "repo-b")
          ) {
            return null;
          }
          return value;
        });

        const secondMetrics = secondSnapshot.metrics as MetricsPayload;
        const secondCpu = secondMetrics.cpuUsage!;
        assert.ok(secondCpu.wallUs > 0);
        assert.ok(secondCpu.userUs >= 0 && secondCpu.systemUs >= 0);
        assert.equal(secondCpu.cpuPct, (100 * (secondCpu.userUs + secondCpu.systemUs)) / secondCpu.wallUs);
        const churn = secondMetrics.workerChurn!;
        assert.deepEqual(churn.byRole["fleet-mirror-mat"], { spawnCount: 2, exitCount: 2, activeCount: 0 });
        assert.deepEqual(churn.byRole["replica-obj-gc"], { spawnCount: 1, exitCount: 1, activeCount: 0 });
        assert.equal(churn.byRole.diagnostics?.activeCount, 1);

        const logRecords = readdirSync(path.join(root, "logs"))
          .filter((name) => name.includes("diagnostics"))
          .flatMap((name) =>
            readFileSync(path.join(root, "logs", name), "utf8")
              .split("\n")
              .filter((line) => line.startsWith("{"))
              .map((line) => JSON.parse(line) as { reason?: string; metrics?: MetricsPayload }),
          );
        const persisted = logRecords.filter(
          (row) => row.reason === "metrics" && row.metrics?.cpuUsage && row.metrics?.workerChurn,
        );
        assert.ok(persisted.length >= 2, "diagnostics worker must persist cpuUsage and workerChurn to JSONL");
      } finally {
        await diagnostics.close();
      }
    } finally {
      removeTempRepository(root);
    }
  },
);
