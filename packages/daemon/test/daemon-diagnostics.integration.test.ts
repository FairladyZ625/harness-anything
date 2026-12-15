// harness-test-tier: integration
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { StatementSync } from "node:sqlite";
import test, { describe, type TestContext } from "node:test";
import { TLSSocket } from "node:tls";
import { type TransferListItem, Worker } from "node:worker_threads";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import { fleetBaseBackupTrace } from "@harness-anything/storage";
import { waitForDurableCondition, waitForDurableValue } from "../../../tools/fixtures/event-arrival.ts";
import { assertPerformanceBudget } from "../../../tools/fixtures/performance-budget.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { daemonDiagnosticsEndpoint, localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { openDaemonJsonRpcClientAt, requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { daemonConnLogFileStem, type DaemonTrafficLogEntry, openDaemonConnLog } from "../src/daemon-host/conn-log.ts";
import { openDaemonDiagnostics } from "../src/daemon-host/daemon-diagnostics.ts";
import type { DaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  type DaemonOperationObserver,
  markDaemonOperationPhase,
  observeDaemonOperation,
  withDaemonObservation,
} from "../src/daemon-host/daemon-operation.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell-types.ts";
import { daemonRequestLogPath, openDaemonRequestLog } from "../src/daemon-host/request-log.ts";
import {
  attachActiveRuntime,
  createActiveRuntime,
  disposeActiveRuntimeObservations,
  runtimeHandleActivity,
} from "../src/daemon-host/runtime-spawn-active.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { makeScheduleScheduler } from "../src/daemon-host/schedule-scheduler.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import type { openDaemonMemoryLedger } from "../src/writer-cell/daemon-diagnostics-memory.ts";
import { measureCpuWindow } from "./fixtures/diagnostics-cpu-window.ts";
import {
  fleetReplicationFixture,
  replicationPeer,
  replicationRepoId,
  waitForState,
} from "./fleet-replication.fixture.ts";
import { fleetFixture, rawPeer } from "./fleet-tls-session.fixture.ts";
import { tasklessSettlementRuntime } from "./runtime-spawn-settlement.fixtures.ts";

// --- Original host: daemon-diagnostics.integration.test.ts ---
describe("daemon-diagnostics", () => {
  // The fixture announces actual transport readiness. Only connect has a watchdog; response waits
  // follow JSON-RPC arrival and the enclosing node:test timeout is their hang guard.
  const connectWatchdogMs = 20_000;
  // The paired 16-worker/4-vCPU campaign exceeded the old 20s whole-test watchdog during
  // fixture cold start. This bounds a hung test; correctness still depends only on RPC/state arrival.

  async function fixture(mode: string) {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-diag-")),
      endpoint = localUserDaemonEndpoint(userRoot, `diagnostics-${mode}`),
      child = fork(new URL("./daemon-diagnostics.fixture.ts", import.meta.url), [userRoot, endpoint, mode], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
    let stderr = "";
    child.stderr!.on("data", (chunk) => {
      stderr += chunk;
    });
    const closed = once(child, "close");
    const childFailure = (code: number | null, signal: NodeJS.Signals | null) =>
      new Error(`diagnostics fixture ${mode} exited with ${signal ?? code}: ${stderr}`);
    const send = (command: string) =>
      new Promise<void>((resolve, reject) => {
        child.send(command, (error) => (error ? reject(error) : resolve()));
      });
    const message = async (key: string) => {
      for (;;) {
        const [value] = await Promise.race([
          once(child, "message"),
          closed.then(([code, signal]) => {
            throw childFailure(code, signal);
          }),
        ]);
        if (value[key]) return value;
      }
    };
    await message("ready");
    return {
      userRoot,
      endpoint,
      send,
      message,
      close: async () => {
        try {
          const sendError = child.connected
            ? await send(mode === "drain" ? "release" : "close").then(
                () => undefined,
                (error: unknown) => error,
              )
            : undefined;
          const [code, signal] = await closed;
          if (code !== 0) throw childFailure(code, signal);
          if (sendError) throw sendError;
        } finally {
          removeTempRepository(userRoot);
        }
      },
    };
  }
  async function diagnostic(endpoint: string) {
    return requestDaemonJsonRpcAt(daemonDiagnosticsEndpoint(endpoint), "daemon.status", {}, connectWatchdogMs);
  }
  async function until(endpoint: string, predicate: (value: Record<string, unknown>) => boolean) {
    return waitForDurableValue(async () => {
      const value = await diagnostic(endpoint);
      return predicate(value) ? value : null;
    });
  }
  for (const mode of ["javascript", "native"]) {
    test(`independent diagnostics records an in-flight ${mode} stall and recovery`, { timeout: 90_000 }, async () => {
      const f = await fixture(mode);
      let client: Awaited<ReturnType<typeof openDaemonJsonRpcClientAt>> | undefined;
      try {
        // Complete the real protocol handshake before arming fault injection: under contention its
        // own authentication stall must not be mistaken for the status operation we intend to block.
        client = await openDaemonJsonRpcClientAt(f.endpoint, connectWatchdogMs);
        const normal = await until(f.endpoint, (value) => value.metrics !== null);
        assert.equal(normal.state, "running");
        if (process.platform !== "win32")
          assert.equal(statSync(daemonDiagnosticsEndpoint(f.endpoint)).mode & 0o777, 0o600);
        const armed = f.message("armed");
        await Promise.all([f.send("arm"), armed]);
        const request = client.request("daemon.status", {});
        const [, blockedOperation] = await Promise.all([
          request,
          (async () => {
            const stalled = await until(
                f.endpoint,
                (value) =>
                  value.stalled === true &&
                  (value.inFlight as { method: string; phase: string }[]).some(
                    (operation) => operation.method === "daemon.status" && operation.phase === mode,
                  ),
              ),
              inFlight = stalled.inFlight as { id: string; method: string; actor: string; phase: string }[];
            console.log("stall evidence during request", mode, JSON.stringify(stalled));
            assert.equal(inFlight.length, 1);
            assert.equal(inFlight[0]!.method, "daemon.status");
            assert.match(inFlight[0]!.actor, /^local-user-/u);
            assert.equal(inFlight[0]!.phase, mode);
            assert.equal(typeof stalled.rss, "number");
            await assert.rejects(
              requestDaemonJsonRpcAt(daemonDiagnosticsEndpoint(f.endpoint), "daemon.stop", {}, connectWatchdogMs),
              /Read-only/u,
            );
            return inFlight[0]!;
          })(),
        ]);
        const readRecords = () =>
          readdirSync(path.join(f.userRoot, "logs"))
            .filter((name) => name.includes("diagnostics"))
            .flatMap((name) =>
              readFileSync(path.join(f.userRoot, "logs", name), "utf8")
                .split("\n")
                .slice(0, -1)
                .map((line) => JSON.parse(line)),
            );
        const includesBlockedOperation = (record: Record<string, unknown>) =>
          Array.isArray(record.inFlight) &&
          record.inFlight.some((operation) => operation.id === blockedOperation.id && operation.phase === mode);
        const recovered = await until(f.endpoint, (value) => {
          const record = (value.recentStalls as Record<string, unknown>[]).find(includesBlockedOperation);
          return (
            (value.inFlight as unknown[]).length === 0 &&
            typeof record?.durationMs === "number" &&
            record.stackStatus !== "pending" &&
            readRecords().some((row) => row.reason === "stall_ended" && includesBlockedOperation(row)) &&
            readRecords().some((row) => row.reason === "metrics" && row.metrics?.eventLoopDelayMs.max > 1_000)
          );
        });
        console.log("stack experiment", mode, JSON.stringify(recovered.recentStalls));
        const records = readRecords();
        assert.ok(records.some((row) => row.reason === "stall_started" && includesBlockedOperation(row)));
        assert.ok(
          records.some(
            (row) => row.reason === "stall_ended" && includesBlockedOperation(row) && row.durationMs >= 2_000,
          ),
        );
        assert.ok(records.some((row) => row.reason === "metrics" && row.metrics?.eventLoopDelayMs.max > 1_000));
      } finally {
        client?.close();
        await f.close();
      }
    });
  }

  test(
    "real daemon keeps independent status available while a shutdown item is held",
    { timeout: 90_000 },
    async () => {
      const f = await fixture("drain");
      try {
        const draining = f.message("draining");
        await Promise.all([f.send("stop"), draining]);
        const status = await diagnostic(f.endpoint);
        assert.equal(status.state, "stopping");
        assert.ok((status.inFlight as { method: string }[]).some((operation) => operation.method === "daemon.close"));
      } finally {
        await f.close();
      }
    },
  );

  test(
    "closing diagnostics mid-javascript stall drains stack-collector and exits cleanly",
    { timeout: 60_000 },
    async () => {
      for (let round = 0; round < 3; round += 1) {
        const f = await fixture("javascript");
        let client: Awaited<ReturnType<typeof openDaemonJsonRpcClientAt>> | undefined;
        try {
          client = await openDaemonJsonRpcClientAt(f.endpoint, connectWatchdogMs);
          await until(f.endpoint, (value) => value.metrics !== null);
          const armed = f.message("armed");
          await Promise.all([f.send("arm"), armed]);
          const request = client.request("daemon.status", {});
          await until(f.endpoint, (value) => value.stalled === true);
          await request;
        } finally {
          client?.close();
          await f.close();
        }
      }
    },
  );
});

// --- Consolidated from daemon-diagnostics-memory.integration.test.ts ---
describe("daemon-diagnostics-memory", () => {
  test(
    "diagnostic socket includes its own worker and nested worker isolates, then removes exits",
    { timeout: 30_000 },
    async () => {
      const userRoot = mkdtempSync(path.join(tmpdir(), "ha-memory-ledger-")),
        endpoint = localUserDaemonEndpoint(userRoot, "memory");
      const diagnostics = await openDaemonDiagnostics({
        userRoot,
        endpoint,
        daemonId: "memory",
        metricsIntervalMs: 20,
      });
      const worker = new Worker(new URL("./fixtures/diagnostics-memory-tree.ts", import.meta.url), {
        name: "memory-parent",
        workerData: { nested: true },
      });
      try {
        await once(worker, "message");
        type Memory = ReturnType<ReturnType<typeof openDaemonMemoryLedger>["snapshot"]>;
        let memory: Memory | undefined,
          hasMetrics = false;
        const read = async () => {
          const snapshot = await requestDaemonJsonRpcAt(
            daemonDiagnosticsEndpoint(endpoint),
            "daemon.status",
            {},
            500,
            2_000,
          );
          hasMetrics = snapshot.metrics !== null && snapshot.metrics !== undefined;
          memory = (snapshot.metrics as { memory?: Memory } | undefined)?.memory;
          return memory;
        };
        await waitForDurableCondition(async () => {
          await read();
          return hasMetrics;
        });
        assert.ok(memory, "the live diagnostic snapshot must contain the all-thread memory ledger");
        await waitForDurableCondition(async () => {
          const value = await read();
          return value?.workers.sampled === 3 && value.workers.byRole["nested-memory"]?.sampled === 1;
        });
        assert.equal(memory!.workers.active, 3, "diagnostics + parent + nested isolate");
        assert.ok(memory!.workers.external >= 16 * 1024 * 1024);
        assert.equal(memory!.allThreads.heapTotal, memory!.mainThread.heapTotal + memory!.workers.heapTotal);
        console.log("DIAGNOSTICS_MEMORY", JSON.stringify(memory!));
        const reply = once(worker, "message");
        worker.postMessage("stop-child");
        await reply;
        console.log("MEMORY_STEP nested exit acknowledged");
        await waitForDurableCondition(async () => (await read())?.workers.active === 2);
        console.log("MEMORY_STEP two isolates observed");
        await worker.terminate();
        await waitForDurableCondition(async () => (await read())?.workers.active === 1);
        console.log("MEMORY_STEP one isolate observed");
      } finally {
        await worker.terminate();
        console.log("MEMORY_STEP closing diagnostics");
        await diagnostics.close();
        console.log("MEMORY_STEP diagnostics closed");
        removeTempRepository(userRoot);
      }
    },
  );
});

// --- Consolidated from daemon-diagnostics-overhead.integration.test.ts ---
describe("daemon-diagnostics-overhead", () => {
  const REGISTRATIONS_PER_SECOND = 100,
    REGISTRATIONS_PER_TICK = REGISTRATIONS_PER_SECOND / 10, // one 100 ms tick
    MEASURED_TICKS = 100, // 100 ticks × 100 ms = the 10 s window the 2 % budget is stated over
    REGISTRATIONS = REGISTRATIONS_PER_SECOND * 10;

  // The product budget is 2 % of one CPU at 100 registrations/s. A CPU-percent assertion cannot gate
  // at that margin on shared runners: identical code measured 1.56–2.52 % of one CPU across Linux
  // hosts and GitHub runners, the empty baseline on the isolation server ranged 14–119 ms, and a
  // fresh process' first window absorbs one-time worker startup. So also gate the deterministic
  // workload that produces the CPU: registrations are published through the shared in-flight table,
  // so no registration may cross the thread boundary as a message (or as a batch of them), and no
  // registration may persist a record. Nightly runs retain the 2 % CPU budget.
  // Count the real main-thread → worker messages, not observer calls, so a per-registration send or a
  // batch send fails even when it bypasses the observer contract.
  function monitorWorkerMessages() {
    const types: string[] = [],
      original = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, value: unknown, transferList?: readonly TransferListItem[]) {
      const type = (value as { type?: unknown } | null)?.type;
      types.push(typeof type === "string" ? type : "unknown");
      original.call(this, value, transferList);
    };
    return {
      types,
      restore: () => {
        Worker.prototype.postMessage = original;
      },
    };
  }

  let registrations = 0;
  function register() {
    registrations += 1;
    return observeDaemonOperation({ method: "fixture.request", repoId: "repo-a", actor: "node-a" }, () => {
      markDaemonOperationPhase("projection-read");
    });
  }

  test(
    "watchdog registration at 100 requests per second shares in-flight state without per-request messages",
    { timeout: 40_000 },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-diag-cpu-")),
        endpoint = localUserDaemonEndpoint(root, "diagnostics-cpu");
      try {
        const diagnostics = await openDaemonDiagnostics({ userRoot: root, daemonId: "cpu", endpoint }),
          monitored = monitorWorkerMessages(),
          held = diagnostics.observer.begin({ method: "fixture.held", phase: "measuring" });
        let observed: Awaited<ReturnType<typeof measureCpuWindow>> = { cpuMs: 0, elapsedMs: 1, cpuPercent: 0 };
        const messages = { begin: 0, update: 0, end: 0, batches: 0, other: 0 };
        try {
          // Settle the worker's one-time startup and JIT outside the measured window; otherwise the
          // first window reports startup as resident overhead and overstates the budget.
          await withDaemonObservation(diagnostics.observer, () =>
            measureCpuWindow(10, REGISTRATIONS_PER_TICK, register),
          );
          const firstMeasuredMessage = monitored.types.length,
            firstMeasuredRegistration = registrations;
          observed = await withDaemonObservation(diagnostics.observer, () =>
            measureCpuWindow(MEASURED_TICKS, REGISTRATIONS_PER_TICK, register),
          );
          for (const type of monitored.types.slice(firstMeasuredMessage)) {
            if (type === "begin") messages.begin += 1;
            else if (type === "update") messages.update += 1;
            else if (type === "end") messages.end += 1;
            else if (type === "operations") messages.batches += 1;
            else messages.other += 1;
          }
          const status = await requestDaemonJsonRpcAt(
            daemonDiagnosticsEndpoint(endpoint),
            "daemon.status",
            {},
            1_000,
            2_000,
          );
          // The held operation proves the worker reads the same shared table the measured workload
          // writes; a registration cannot hide behind a message-based path.
          const inFlight = status.inFlight as { method: string; phase: string }[];
          assert.deepEqual(
            inFlight.map(({ method, phase }) => ({ method, phase })),
            [{ method: "fixture.held", phase: "measuring" }],
          );
          assert.ok((status.metrics as Record<string, unknown>).heapUsed! > 0);
          assert.equal(registrations - firstMeasuredRegistration, REGISTRATIONS);
        } finally {
          held.end();
          monitored.restore();
          await diagnostics.close();
        }
        const files = readdirSync(path.join(root, "logs")).filter((name) => name.includes("diagnostics")),
          contents = files.map((name) => readFileSync(path.join(root, "logs", name), "utf8")),
          bytes = contents.reduce((size, text) => size + Buffer.byteLength(text), 0),
          records = contents
            .flatMap((text) => text.split("\n").filter((line) => line.startsWith("{")))
            .map((line) => JSON.parse(line) as { reason?: string }),
          periodicRecords = records.filter((record) => record.reason === "metrics"),
          stallRecords = records.filter((record) => String(record.reason ?? "").startsWith("stall_")),
          registrationMessages = messages.begin + messages.update + messages.end,
          registrationMessageBatches = messages.batches,
          report = {
            node: process.version,
            platform: process.platform,
            windowMs: Math.round(observed.elapsedMs),
            cpuMs: observed.cpuMs,
            cpuPercent: observed.cpuPercent,
            budgetPercent: 2,
            registrations: REGISTRATIONS,
            registrationMessages,
            registrationMessageBatches,
            messagesPerSecond: (registrationMessages + registrationMessageBatches) / (observed.elapsedMs / 1_000),
            otherMessages: messages.other,
            persistedRecords: records.length,
            periodicRecords: periodicRecords.length,
            stallRecords: stallRecords.length,
            bytesPerDay: (bytes * 86_400_000) / observed.elapsedMs,
          };
        console.log("diagnostics workload measurement", JSON.stringify(report));

        assert.equal(registrationMessages, 0, `per-registration messages: ${JSON.stringify(report)}`);
        assert.equal(registrationMessageBatches, 0, `registration batches: ${JSON.stringify(report)}`);
        assert.ok(messages.other <= 2, `non-registration messages: ${JSON.stringify(report)}`);
        assert.equal(
          records.length - periodicRecords.length - stallRecords.length,
          0,
          `registration must not persist a record per request: ${JSON.stringify(report)}`,
        );
        assert.ok(periodicRecords.length <= 4, `periodic persistence: ${JSON.stringify(report)}`);
        assertPerformanceBudget(observed.cpuPercent, 2, `steady-state CPU budget: ${JSON.stringify(report)}`);
      } finally {
        removeTempRepository(root);
      }
    },
  );

  // Observe each transition through the real socket; message accounting stays outside the CPU window.
  test("diagnostics publishes every in-flight phase instead of retaining the first update", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-diag-messages-")),
      endpoint = localUserDaemonEndpoint(root, "diagnostics-messages"),
      diagnostics = await openDaemonDiagnostics({ userRoot: root, daemonId: "messages", endpoint });
    try {
      await withDaemonObservation(diagnostics.observer, () =>
        observeDaemonOperation({ method: "fixture.request" }, async () => {
          for (const phase of [
            "authorization",
            "repository-admission",
            "write-queue",
            "write-execution",
            "serialization",
            "reply",
          ]) {
            markDaemonOperationPhase(phase);
            const status = await requestDaemonJsonRpcAt(
              daemonDiagnosticsEndpoint(endpoint),
              "daemon.status",
              {},
              1_000,
              2_000,
            );
            const operations = status.inFlight as { method: string; phase: string }[];
            assert.deepEqual(
              operations.map(({ method, phase }) => ({ method, phase })),
              [{ method: "fixture.request", phase }],
            );
          }
        }),
      );
      const status = await requestDaemonJsonRpcAt(
        daemonDiagnosticsEndpoint(endpoint),
        "daemon.status",
        {},
        1_000,
        2_000,
      );
      assert.deepEqual(status.inFlight, []);
    } finally {
      await diagnostics.close();
      removeTempRepository(root);
    }
  });
});

// --- Consolidated from daemon-diagnostics-trace.integration.test.ts ---
describe("daemon-diagnostics-trace", () => {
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
});

// --- Consolidated from daemon-command-attribution.integration.test.ts ---
describe("daemon-command-attribution", () => {
  function tempRoot(t: TestContext): string {
    const root = mkdtempSync(path.join(os.tmpdir(), "harness-command-attribution-"));
    t.after(() => removeTempRepository(root));
    return root;
  }

  // The read branch only needs the exit validator's shape: attribution happens before the host read.
  function stubHost(): DaemonHost {
    return { read: async () => ({ ok: true }) } as unknown as DaemonHost;
  }

  function connRecords(userRoot: string, daemonId: string): Record<string, unknown>[] {
    const dir = path.join(userRoot, "logs"),
      day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    return readdirSync(dir)
      .filter((name) => name.startsWith(daemonConnLogFileStem(daemonId)) && name.includes(day))
      .sort()
      .flatMap((name) =>
        readFileSync(path.join(dir, name), "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      );
  }

  // The positive control research 3 could not produce: a real CLI-shaped invocation of `ha agenda`
  // (dedicated connection, hello carrying the parsed command id and the session actor) must land in
  // BOTH sinks keyed by the CLI command name with the caller's identity — not by repo.agenda.read.
  test("a CLI-shaped agenda invocation is attributed by command name and actor in both request sinks", async (t) => {
    const userRoot = tempRoot(t),
      daemonId = `attribution-${process.pid}`,
      connLog = openDaemonConnLog({ userRoot, daemonId }),
      requestLog = openDaemonRequestLog({ resolveRootDir: () => userRoot });
    const transport = createUnixSocketTransportServer({
      daemonId,
      createProtocolServer: (authContext, emit, connectionId, signal) => {
        const labelled = connLog.connectionOpened(connectionId, authContext.transportKind);
        return createJsonRpcProtocolServer({
          host: stubHost(),
          build: { commit: null },
          authContext: { ...authContext, connectionSignal: signal },
          emit,
          connectionId: labelled,
          recordRequest: requestLog.record,
          recordTraffic: connLog.request,
        });
      },
      onConnectionClosed: (connection) => connLog.connectionClosed(connection.connectionId),
    });
    await transport.start();
    const socketPath = transport.endpoint;
    try {
      const parsed = parseThinCommand(["agenda", "--json"], userRoot);
      assert.equal(parsed.ok, true, "ha agenda parses");
      if (!parsed.ok) return;
      // Exactly what runCommandThroughDaemon forwards: the route id and the session actor.
      const cliResult = await requestDaemonJsonRpcAt(
        socketPath,
        parsed.command.method,
        { repo: { repoId: "canonical" }, payload: {} },
        75,
        undefined,
        { HARNESS_ACTOR: "agent:runtime-session:runtime_positive_control" },
        false,
        parsed.command.id,
      );
      assert.equal((cliResult as { ok?: boolean }).ok, true);
      // The same method without a CLI declaration is the GUI shape: same command key, no actor.
      await requestDaemonJsonRpcAt(socketPath, "repo.agenda.read", { repo: { repoId: "canonical" }, payload: {} }, 75);
      await requestLog.settle();
      await connLog.settle();

      const requests = readFileSync(daemonRequestLogPath(userRoot), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(requests.length, 2);
      const [cli, gui] = requests;
      assert.equal(cli?.method, "repo.agenda.read");
      assert.equal(cli?.command, "agenda");
      assert.equal(cli?.actor, "runtime-session:runtime_positive_control");
      assert.equal(cli?.ok, true);
      assert.equal(gui?.command, "agenda");
      assert.equal(gui?.actor, null, "a GUI-shaped connection declares no session actor");

      const traffic = connRecords(userRoot, daemonId).filter((record) => record.event === "request");
      const agendaLines = traffic.filter((record) => record.method === "repo.agenda.read");
      assert.equal(agendaLines.length, 2);
      for (const line of agendaLines) assert.equal(line.command, "agenda");
      assert.equal(agendaLines[0]?.actor, "runtime-session:runtime_positive_control");
      assert.equal(agendaLines[1]?.actor, `local-user-${process.getuid?.() ?? 0}`);
      const hello = traffic.find((record) => record.method === "protocol.hello");
      assert.equal(hello?.command, "agenda", "the declaring connection's hello names its command");
    } finally {
      await transport.stop();
    }
  });
});

// --- Consolidated from daemon-conn-log.integration.test.ts ---
describe("daemon-conn-log", () => {
  interface ConnRecord {
    readonly event: string;
    readonly conn?: string;
    readonly repoId?: string | null;
    readonly actor?: string | null;
    readonly method?: string | null;
    readonly ok?: boolean;
    readonly code?: string | null;
    readonly detail?: string;
    readonly active?: number;
    readonly requests?: number;
  }

  function tempRoot(t: TestContext): string {
    const root = mkdtempSync(path.join(os.tmpdir(), "harness-daemon-conn-"));
    t.after(() => removeTempRepository(root));
    return root;
  }

  // One socket, several frames, half-closed as soon as every response arrived — the same shape a
  // short-lived CLI client produces (connect, hello, command, close).
  async function session(endpoint: string, frames: readonly string[]): Promise<readonly string[]> {
    return await new Promise((resolve, reject) => {
      const socket = net.connect(endpoint),
        lines: string[] = [];
      socket.on("connect", () => {
        for (const frame of frames) socket.write(`${frame}\n`);
      });
      socket.on("data", (chunk: Buffer) => {
        lines.push(
          ...chunk
            .toString()
            .split("\n")
            .filter((line) => line.length > 0),
        );
        if (lines.length >= frames.length) socket.end();
      });
      socket.on("error", reject);
      socket.on("close", () => resolve(lines));
    });
  }

  test("a live daemon logs hello, dispatched requests, rejections, and connection open/close per socket", async (t) => {
    const userRoot = tempRoot(t),
      daemon = await startDaemon({ daemonId: "connlog", userRoot });
    assert.ok(!("pid" in daemon), "no incumbent daemon can hold a claim over a fresh temp user root");
    try {
      const hello = {
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      };
      const first = await session(daemon.endpoint, [
        JSON.stringify(hello),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "daemon.status" }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "no.such.method" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "repo.settings.read",
          params: { repo: { repoId: "connlog-repo" } },
        }),
      ]);
      assert.equal(first.length, 4);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const second = await session(daemon.endpoint, [JSON.stringify(hello)]);
      assert.equal(second.length, 1);
      await new Promise((resolve) => setTimeout(resolve, 25));
      await daemon.stop();
      const dir = path.join(userRoot, "logs"),
        day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
      const file = readdirSync(dir).find((name) => name === `${daemonConnLogFileStem("connlog")}${day}.jsonl`);
      assert.ok(file, `conn log file for today exists among ${readdirSync(dir).join(", ")}`);
      const records = readFileSync(path.join(dir, file!), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as ConnRecord);
      assert.deepEqual(
        records.filter((record) => record.event === "conn_open").map((record) => record.conn),
        ["c-1", "c-2"],
      );
      const firstRequests = records.filter((record) => record.event === "request" && record.conn === "c-1");
      assert.deepEqual(
        firstRequests.map((record) => record.method),
        ["protocol.hello", "daemon.status", "no.such.method", "repo.settings.read"],
      );
      assert.deepEqual(
        firstRequests.map((record) => record.ok),
        [true, true, false, false],
      );
      assert.equal(firstRequests[1]?.repoId, null);
      assert.equal(firstRequests[1]?.actor, `local-user-${process.getuid?.() ?? 0}`);
      assert.equal(firstRequests[3]?.repoId, "connlog-repo");
      assert.equal(firstRequests[3]?.actor, `local-user-${process.getuid?.() ?? 0}`);
      assert.equal((firstRequests[2] as ConnRecord).code, "-32601");
      assert.equal((firstRequests[2] as ConnRecord).detail, "Method not found");
      const closes = records.filter((record) => record.event === "conn_close");
      assert.deepEqual(
        closes.map((record) => record.conn),
        ["c-1", "c-2"],
      );
      // Sequential sessions: each socket is fully closed before the next dials in, so the count
      // drains to zero at every close; the unit suite covers the overlapping-connection shape.
      assert.equal((closes[0] as ConnRecord).requests, 4);
      assert.equal((closes[0] as ConnRecord).active, 0);
      assert.equal((closes[1] as ConnRecord).requests, 1);
      assert.equal((closes[1] as ConnRecord).active, 0);
    } finally {
      await daemon.stop();
    }
  });
});

// --- Consolidated from daemon-stack-report.integration.test.ts ---
describe("daemon-stack-report", () => {
  for (const mode of ["javascript", "native"]) {
    test(
      `report-on-signal interruption experiment: ${mode}`,
      {
        timeout: 15_000,
        skip: process.platform === "win32" ? "requires POSIX SIGUSR2 diagnostic report signal" : false,
      },
      async () => {
        const root = mkdtempSync(path.join(tmpdir(), "ha-report-")),
          child = fork(new URL("./daemon-stack-report.fixture.mjs", import.meta.url), [], {
            stdio: ["ignore", "ignore", "pipe", "ipc"],
            execArgv: [
              "--report-on-signal",
              "--report-exclude-env",
              "--report-exclude-network",
              `--report-directory=${root}`,
            ],
          });
        let reportWritten!: () => void,
          reportOutput = "";
        const reportComplete = new Promise<void>((resolve) => {
          reportWritten = resolve;
        });
        child.stderr!.on("data", (chunk) => {
          reportOutput += chunk.toString();
          if (reportOutput.includes("Node.js report completed")) reportWritten();
        });
        try {
          await once(child, "message");
          const blocked = once(child, "message");
          child.send(mode);
          const [start] = await blocked;
          const recovered = once(child, "message");
          child.kill("SIGUSR2");
          const [end] = await recovered;
          await reportComplete;
          const files = readdirSync(root);
          assert.equal(files.length, 1);
          const report = JSON.parse(readFileSync(path.join(root, files[0]!), "utf8"));
          console.log(
            "report interruption experiment",
            JSON.stringify({
              mode,
              node: process.version,
              blockingAt: start.blockingAt,
              recoveredAt: end.recoveredAt,
              reportAt: Number(report.header.dumpEventTimeStamp),
              capturedDuringBlock: Number(report.header.dumpEventTimeStamp) < end.recoveredAt,
              javascriptStack: report.javascriptStack,
            }),
          );
        } finally {
          if (child.connected) {
            const exit = once(child, "exit");
            child.send("close");
            await exit;
          }
          removeTempRepository(root);
        }
      },
    );
  }
});

// --- Consolidated from daemon-main-thread-saturation-slo.integration.test.ts ---
describe("daemon-main-thread-saturation-slo", () => {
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
        const reconcile = scheduler
          .start()
          .then(() => ({ elapsed: performance.now() - before, initialReads: started }));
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
});

// --- Consolidated from daemon-fleet-observation.integration.test.ts ---
describe("daemon-fleet-observation", () => {
  function observation() {
    let next = 0;
    const active = new Map<number, Record<string, unknown>>(),
      records: Record<string, unknown>[] = [];
    const observer: DaemonOperationObserver = {
      begin: (fields) => {
        const id = ++next,
          record: Record<string, unknown> = { ...fields };
        records.push(record);
        active.set(id, record);
        return {
          update: (update) => {
            Object.assign(record, update);
            if (typeof update.phase === "string") {
              const sequence = (record.phaseSequence as string[] | undefined) ?? [];
              sequence.push(update.phase);
              record.phaseSequence = sequence;
            }
          },
          end: (trace) => {
            if (trace !== undefined) record.endedAtMs = trace.endedAtMs;
            record.endCount = Number(record.endCount ?? 0) + 1;
            active.delete(id);
          },
        };
      },
    };
    return { observer, active, records };
  }

  test("real Fleet callbacks bind their observer across TLS queues without recording credentials or payloads", async (t) => {
    const f = await fleetFixture(t),
      observed = observation();
    t.after(() => f.close());
    const center = await withDaemonObservation(observed.observer, () => f.center()),
      peer = await rawPeer(f.track, center.port, f.cert, f.subject.nodeId, "machine-secret");
    const response = await peer.request({
      schema: "fleet.operational.read/v1",
      messageId: "observed-read",
      repoId: f.subject.repoId,
      method: "repo.task.dispatches",
      payload: { taskId: f.subject.taskId },
    });
    assert.equal(response.schema, "fleet.operational.read.result/v1");
    assert.ok(observed.records.some((row) => row.method === "fleet.hello"));
    const request = observed.records.find((row) => row.method === "repo.task.dispatches");
    assert.ok(request);
    assert.equal(request.repoId, f.subject.repoId);
    assert.equal(request.actor, `node:${f.subject.nodeId}`);
    assert.equal(request.phase, "reply");
    assert.equal(request.nodeId, f.subject.nodeId);
    assert.ok(Number(request.requestBytes) > 0);
    assert.ok(Number(request.replyBytes) > 0);
    assert.equal(request.outcome, "ok");
    assert.ok((request.phaseSequence as string[]).includes("authorization"), JSON.stringify(request.phaseSequence));
    assert.ok((request.phaseSequence as string[]).includes("projection-read"), JSON.stringify(request.phaseSequence));
    assert.ok((request.phaseSequence as string[]).includes("serialization"), JSON.stringify(request.phaseSequence));
    assert.ok((request.phaseSequence as string[]).includes("reply"), JSON.stringify(request.phaseSequence));
    assert.deepEqual(Object.keys(request).sort(), [
      "actor",
      "endCount",
      "endedAtMs",
      "method",
      "nodeId",
      "outcome",
      "phase",
      "phaseMark",
      "phaseSequence",
      "replyBytes",
      "repoId",
      "requestBytes",
      "spanId",
      "startedAt",
      "startedAtMs",
      "traceId",
    ]);
    const failedResponse = await peer.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: "observed-failure",
      repoId: "repo-missing",
      accessToken: "invalid-token",
      includeGitMetadata: false,
    });
    assert.equal(failedResponse.schema, "fleet.error/v1");
    const failed = observed.records.find((row) => row.method === "fleet.repo.metadata.get/v1");
    assert.ok(failed);
    assert.equal(failed.outcome, "error");
    assert.ok(Number(failed.requestBytes) > 0);
    assert.ok(Number(failed.replyBytes) > 0);
    assert.ok((failed.phaseSequence as string[]).includes("serialization"), JSON.stringify(failed.phaseSequence));
    assert.ok((failed.phaseSequence as string[]).includes("reply"), JSON.stringify(failed.phaseSequence));
    assert.ok(!JSON.stringify(observed.records).includes("machine-secret"));
    assert.equal(observed.active.size, 0);
  });

  async function failingCenter(t: TestContext, nodeOwner: (nodeId: string) => Promise<string | null>) {
    const f = await fleetFixture(t),
      observed = observation(),
      traffic: DaemonTrafficLogEntry[] = [];
    const center = await withDaemonObservation(observed.observer, () =>
      f.hold(
        listenFleetTls({
          host: f.host,
          stateRoot: f.stateRoot,
          ...f.writerOptions,
          key: f.key,
          cert: f.cert,
          authenticate: () => true,
          nodeOwner,
          recordTraffic: (row) => traffic.push(row),
          onError: (entry) => f.transportErrors.push(entry),
        }),
      ),
    );
    return { f, center, observed, traffic };
  }

  test("Fleet error encoding and backpressure belong to serialization and reply until delivery ends", async (t) => {
    const { f, center, observed, traffic } = await failingCenter(t, async () => null),
      peer = await rawPeer(f.track, center.port, f.cert, f.subject.nodeId, "machine-secret"),
      started = Promise.withResolvers<TLSSocket>(),
      hrtime = process.hrtime.bigint,
      stringify = JSON.stringify,
      write = TLSSocket.prototype.write;
    let offset = 0n,
      encoded = false;
    t.mock.method(process.hrtime, "bigint", () => hrtime() + offset);
    t.mock.method(JSON, "stringify", (value: unknown, ...args: unknown[]) => {
      if (!encoded && (value as { schema?: string })?.schema === "fleet.error/v1") {
        encoded = true;
        offset += 30_000_000n;
      }
      return Reflect.apply(stringify, JSON, [value, ...args]);
    });
    t.mock.method(TLSSocket.prototype, "write", function (this: TLSSocket, chunk: unknown, ...args: unknown[]) {
      const sent = Reflect.apply(write, this, [chunk, ...args]);
      if (typeof chunk === "string" && chunk.includes('"schema":"fleet.error/v1"')) {
        started.resolve(this);
        return false;
      }
      return sent;
    });
    const response = peer.request({ schema: "fleet.device.sessions.revoke/v1", messageId: "slow-error" }),
      socket = await started.promise;
    try {
      assert.equal(traffic.length, 0, "error operation must stay open while its socket is backpressured");
      assert.equal(observed.active.size, 1);
      offset += 50_000_000n;
    } finally {
      socket.emit("drain");
    }
    assert.equal((await response).schema, "fleet.error/v1");
    await waitForState(() => traffic.length === 1, "error delivery settled");
    const row = traffic[0]!,
      duration = (name: string) =>
        (row.phases ?? [])
          .filter((phase) => phase.name === name)
          .reduce((total, phase) => total + phase.endedAtMs - phase.startedAtMs, 0);
    assert.ok(duration("serialization") >= 30, JSON.stringify(row.phases));
    assert.ok(duration("reply") >= 50, JSON.stringify(row.phases));
    assert.equal(row.ok, false);
    assert.equal(row.code, "node_owner_unregistered");
    assert.ok(Number(row.replyBytes) > 0);
    assert.equal(observed.active.size, 0);
    assert.equal(observed.records.at(-1)!.endCount, 1);
  });

  test("two Fleet nodes reuse a messageId, fail together and settle their own deliveries out of order", async (t) => {
    const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()],
      verdicts = [Promise.withResolvers<string | null>(), Promise.withResolvers<string | null>()],
      { f, center, observed, traffic } = await failingCenter(t, (nodeId) => {
        const index = nodeId === "node-one" ? 0 : 1;
        entered[index]!.resolve();
        return verdicts[index]!.promise;
      }),
      peerA = await rawPeer(f.track, center.port, f.cert, f.subject.nodeId, "machine-secret"),
      peerB = await rawPeer(f.track, center.port, f.cert, f.peerSubject.nodeId, "machine-secret");
    const frame = {
        schema: "fleet.device.sessions.revoke/v1" as const,
        messageId: "shared-failure",
      },
      a = peerA.request(frame),
      b = peerB.request(frame);
    await Promise.all(entered.map((entry) => entry.promise));
    assert.equal(observed.active.size, 2);
    // Both handlers have failed before either delivery finishes; B sends first and has a different byte count.
    verdicts[0]!.resolve(null);
    verdicts[1]!.reject(Object.assign(new Error("node-two owner registry unavailable"), { code: "registry_down" }));
    const write = TLSSocket.prototype.write,
      blocked = Promise.withResolvers<TLSSocket>();
    t.mock.method(TLSSocket.prototype, "write", function (this: TLSSocket, chunk: unknown, ...args: unknown[]) {
      const sent = Reflect.apply(write, this, [chunk, ...args]);
      if (typeof chunk === "string" && chunk.includes('"code":"node_owner_unregistered"')) {
        blocked.resolve(this);
        return false;
      }
      return sent;
    });
    const socket = await blocked.promise;
    try {
      assert.equal((await b).schema, "fleet.error/v1");
      await waitForState(() => traffic.length === 1, "B settled while A waits for drain");
      assert.equal(traffic[0]!.nodeId, "node-two");
      assert.equal(observed.active.size, 1);
    } finally {
      socket.emit("drain");
    }
    assert.equal((await a).schema, "fleet.error/v1");
    // Drain resumes only promise/iterator continuations. Cross a macrotask boundary to let
    // the pump finish, then assert both owners, before checking individual error details.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(traffic.length, 2, JSON.stringify({ traffic, active: [...observed.active.values()] }));
    assert.equal(traffic[0]!.code, "registry_down");
    const failed = observed.records.filter((row) => row.method === frame.schema);
    assert.equal(failed.length, 2, JSON.stringify(failed));
    for (const row of failed) {
      assert.equal(row.outcome, "error");
      assert.ok(Number(row.replyBytes) > 0);
      assert.equal(row.endCount, 1);
      assert.equal(row.replyBytes, traffic.find((entry) => entry.nodeId === row.nodeId)!.replyBytes);
    }
    assert.notEqual(traffic[0]!.replyBytes, traffic[1]!.replyBytes);
    assert.equal(observed.active.size, 0);
  });

  test("a Fleet failure after disconnect ends its request once with zero sent bytes", async (t) => {
    const entered = Promise.withResolvers<void>(),
      verdict = Promise.withResolvers<string | null>(),
      { f, center, observed, traffic } = await failingCenter(t, () => {
        entered.resolve();
        return verdict.promise;
      }),
      peer = await rawPeer(f.track, center.port, f.cert, f.subject.nodeId, "machine-secret");
    peer.write({ schema: "fleet.device.sessions.revoke/v1", messageId: "disconnected-error" });
    await entered.promise;
    center.disconnectNode(f.subject.nodeId);
    await peer.closed;
    verdict.resolve(null);
    await waitForState(() => traffic.length === 1, "disconnected failure settled");
    assert.equal(traffic[0]!.replyBytes, 0);
    assert.equal(traffic[0]!.ok, false);
    assert.equal(observed.active.size, 0);
    assert.equal(observed.records.at(-1)!.endCount, 1);
  });

  test(
    "real replication stream and basebackup remain visible until their own completion",
    { timeout: 60_000 },
    async (t) => {
      const f = await fleetReplicationFixture(t),
        observed = observation(),
        center = await withDaemonObservation(observed.observer, () => f.openCenter()),
        peer = await replicationPeer(f.track, center.port, f.cert, "edge-one", "secret-edge-one", "0".repeat(40));
      const accepted = await peer.request({
        type: "replica.start",
        repoId: replicationRepoId,
        position: null,
        edgeBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      });
      assert.equal(accepted.type, "replica.accept");
      const stream = [...observed.active.values()].find((row) => row.method === "replica.start");
      assert.ok(stream);
      assert.equal(stream.repoId, replicationRepoId);
      assert.equal(stream.actor, "node:edge-one");
      assert.equal(stream.phase, "replication-stream");
      await waitForState(
        () => observed.records.some((row) => row.method === "fleet.basebackup" && row.repoId === replicationRepoId),
        "observed real basebackup",
      );
      assert.ok(observed.records.some((row) => row.method === "fleet.basebackup" && row.phase === "archive"));
      peer.close();
      await peer.closed;
      await waitForState(
        () => ![...observed.active.values()].some((row) => row.method === "replica.start"),
        "observed stream removed",
      );
      await center.close();
      assert.equal(observed.active.size, 0);
    },
  );

  test("Fleet TLS recordTraffic marks wait:true for repo.events.read only when waitMs > 0", async (t) => {
    const f = await fleetFixture(t),
      observed = observation(),
      traffic: DaemonTrafficLogEntry[] = [],
      connLog = openDaemonConnLog({ userRoot: f.root, daemonId: "fleet-wait-probe", slowRequestMs: -1 });
    t.after(() => f.close());
    const center = await withDaemonObservation(observed.observer, () =>
        f.hold(
          listenFleetTls({
            host: {
              ...f.host,
              awaitRuntimeSessions: async () => ({ ok: true, status: "ready", outcome: "succeeded", exitCode: 0 }),
            },
            stateRoot: f.stateRoot,
            ...f.writerOptions,
            key: f.key,
            cert: f.cert,
            authenticate: (nodeId, credential) => nodeId === f.subject.nodeId && credential === "machine-secret",
            nodeOwner: (nodeId) => f.owners.nodeOwner(nodeId),
            verifyHuman: (auth) => createIdentitySession(f.userRoot).bind(auth),
            recordTraffic: (row) => {
              traffic.push(row);
              connLog.request(row);
            },
            onError: (entry) => f.transportErrors.push(entry),
          }),
        ),
      ),
      peer = await rawPeer(f.track, center.port, f.cert, f.subject.nodeId, "machine-secret");

    for (const [messageId, method, payload] of [
      ["events-long-poll", "repo.events.read", { afterRevision: 0, limit: 10, waitMs: 25_000 }],
      ["events-sync-zero", "repo.events.read", { afterRevision: 0, limit: 10, waitMs: 0 }],
      ["events-sync-omitted", "repo.events.read", { afterRevision: 0, limit: 10 }],
      ["sessions-await", "repo.agentRuntime.sessions.await", { runtimeSessionIds: ["sess-1"] }],
      ["ordinary-read", "repo.task.dispatches", { taskId: f.subject.taskId }],
    ] as const) {
      const response = await peer.request({
        schema: "fleet.operational.read/v1",
        messageId,
        repoId: f.subject.repoId,
        method,
        payload,
      });
      assert.equal(response.schema, "fleet.operational.read.result/v1", JSON.stringify(response));
    }
    await waitForState(() => traffic.length === 5, "all five fleet operational reads recorded");
    await connLog.settle();

    assert.deepEqual(
      traffic.map((row) => ({ method: row.method, transport: row.transport, wait: row.wait })),
      [
        { method: "repo.events.read", transport: "fleet-tls", wait: true },
        { method: "repo.events.read", transport: "fleet-tls", wait: false },
        { method: "repo.events.read", transport: "fleet-tls", wait: false },
        { method: "repo.agentRuntime.sessions.await", transport: "fleet-tls", wait: true },
        { method: "repo.task.dispatches", transport: "fleet-tls", wait: false },
      ],
    );
    const logsDir = path.join(f.root, "logs"),
      connLines = readFileSync(path.join(logsDir, readdirSync(logsDir)[0]!), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event?: string; transport?: string; method?: string; wait?: boolean })
        .filter((line) => line.event === "request");
    assert.deepEqual(
      connLines.map((line) => ({ transport: line.transport, method: line.method, wait: line.wait === true })),
      [
        { transport: "fleet-tls", method: "repo.events.read", wait: true },
        { transport: "fleet-tls", method: "repo.events.read", wait: false },
        { transport: "fleet-tls", method: "repo.events.read", wait: false },
        { transport: "fleet-tls", method: "repo.agentRuntime.sessions.await", wait: true },
        { transport: "fleet-tls", method: "repo.task.dispatches", wait: false },
      ],
    );
  });
});
