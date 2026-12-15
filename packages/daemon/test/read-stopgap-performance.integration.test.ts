// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test, { describe } from "node:test";
import { Worker } from "node:worker_threads";
import {
  BASE_BACKUP_ARCHIVE_ROOT,
  type BaseBackupMetadata,
  type BaseBackupObjectEntry,
  openReplicationSlots,
  type ReplicationPosition,
} from "@harness-anything/storage";
import * as tar from "tar";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { type ReplicationTarget, runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import { type ReplicationSource, runWalSender } from "../src/daemon-host/fleet/walsender.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import {
  OBJECT_SYNC_PIPELINE_CAPABILITY,
  REPLICATION_BINARY_CHUNK_BYTES,
  REPLICATION_CHUNK_BYTES,
  ReplicationDecoder,
  type ReplicationFrame,
  type ReplicationPeer,
  serializeReplicationWireFrame,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  SNAPSHOT_RESUME_CAPABILITY,
} from "../src/fleet-sync/fleet/protocol.ts";
import { initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { createSnapshotResumeCases } from "./read-stopgap-performance.cases.ts";
import { createReadCostObservabilityCases } from "./read-stopgap-performance.read-cost.cases.mjs";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";

// --- Original host: read-stopgap-performance.integration.test.ts ---
describe("read-stopgap-performance", () => {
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
});

// --- Consolidated from snapshot-pack-wire.integration.test.ts ---
describe("snapshot-pack-wire", () => {
  function createWirePeerPair(
    options: {
      readonly onCenterToEdge?: (frame: ReplicationFrame, wireBytes: number) => void;
      readonly onEdgeToCenter?: (frame: ReplicationFrame, wireBytes: number) => void;
    } = {},
  ): {
    readonly centerPeer: ReplicationPeer;
    readonly edgePeer: ReplicationPeer;
  } {
    const edgeDecoder = new ReplicationDecoder();
    const centerDecoder = new ReplicationDecoder();
    const toEdge: ReplicationFrame[] = [];
    const toCenter: ReplicationFrame[] = [];
    const edgeWaiters: Array<{ resolve: (f: ReplicationFrame) => void; reject: (e: unknown) => void }> = [];
    const centerWaiters: Array<{ resolve: (f: ReplicationFrame) => void; reject: (e: unknown) => void }> = [];

    const makeReceive =
      (queue: ReplicationFrame[], waiters: typeof edgeWaiters) =>
      async (signal?: AbortSignal): Promise<ReplicationFrame> => {
        signal?.throwIfAborted();
        const next = queue.shift();
        if (next) return next;
        return new Promise<ReplicationFrame>((resolve, reject) => {
          const onAbort = () => {
            const idx = waiters.indexOf(waiter);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(signal?.reason ?? new Error("aborted"));
          };
          const waiter = {
            resolve: (frame: ReplicationFrame) => {
              signal?.removeEventListener("abort", onAbort);
              resolve(frame);
            },
            reject: (error: unknown) => {
              signal?.removeEventListener("abort", onAbort);
              reject(error);
            },
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          waiters.push(waiter);
        });
      };

    const makeSend =
      (
        decoder: ReplicationDecoder,
        queue: ReplicationFrame[],
        waiters: typeof edgeWaiters,
        hook?: (frame: ReplicationFrame, wireBytes: number) => void,
      ) =>
      async (frame: ReplicationFrame): Promise<void> => {
        const wire = serializeReplicationWireFrame(frame);
        const wireBuf = typeof wire === "string" ? Buffer.from(wire) : wire;
        hook?.(frame, wireBuf.byteLength);
        for (const decoded of decoder.push(wireBuf)) {
          const waiter = waiters.shift();
          if (waiter) waiter.resolve(decoded);
          else queue.push(decoded);
        }
      };

    return {
      centerPeer: {
        send: makeSend(edgeDecoder, toEdge, edgeWaiters, options.onCenterToEdge),
        receive: makeReceive(toCenter, centerWaiters),
      },
      edgePeer: {
        send: makeSend(centerDecoder, toCenter, centerWaiters, options.onEdgeToCenter),
        receive: makeReceive(toEdge, edgeWaiters),
      },
    };
  }

  function makeTestArchive(dir: string, sizeBytes: number) {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "base.tar.gz");
    const bytes = randomBytes(sizeBytes);
    writeFileSync(file, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const metadata: BaseBackupMetadata = {
      schema: "fleet-basebackup/v3",
      readerProfile: { personId: "owner", nodeId: "edge-one" },
      repoId: "repo-pack-test",
      position: { history: "hist-pack", sequence: 5, revision: 5 },
      ledgerGeneration: 3,
      projectionSchema: 1,
    };
    return { file, bytes, sha256, metadata };
  }

  test("snapshot-binary-wire/v1 streams 256 KiB binary frames with zero base64 overhead and supports offset resume", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-bin-wire-"));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    t.after(() => {
      slots.close();
      removeTempRepository(root);
    });

    const archive = makeTestArchive(path.join(root, "center-archive"), REPLICATION_BINARY_CHUNK_BYTES * 2 + 777);
    const snapshotId = "snap-bin-001";
    const lease = slots.claim(
      { repoId: archive.metadata.repoId, nodeId: "edge-one" },
      archive.metadata.position.history,
    );

    const edgeViewRoot = path.join(root, "edge-view");
    const edgeDir = path.join(edgeViewRoot, "staging");
    assert.equal(existsSync(path.join(edgeViewRoot, "current.json")), false);
    const snapshotsRoot = path.join(edgeDir, "snapshots");

    // Phase 1: interrupt after first binary chunk.
    const firstAbort = new AbortController();
    const seenFrames1: string[] = [];
    const maxChunkBytes: number[] = [];
    const pair1 = createWirePeerPair({
      onCenterToEdge: (frame, wireBytes) => {
        seenFrames1.push(frame.type);
        if (frame.type === "replica.data.bin") {
          maxChunkBytes.push(frame.data.byteLength);
          assert.equal(wireBytes, frame.data.byteLength + 13);
        }
      },
    });
    let edgeBinReceived = 0;
    const wrappedEdgePeer1: ReplicationPeer = {
      send: (frame) => pair1.edgePeer.send(frame),
      receive: async (signal) => {
        const frame = await pair1.edgePeer.receive(signal);
        if (frame.type === "replica.data.bin") {
          edgeBinReceived += 1;
          if (edgeBinReceived === 2) {
            firstAbort.abort(new Error("simulated cut"));
          }
        }
        return frame;
      },
    };

    const source: ReplicationSource = {
      read: () => null,
      wait: async () => undefined,
      acknowledged: async () => undefined,
      backup: async (_signal, resume) => ({
        metadata: archive.metadata,
        file: archive.file,
        size: archive.bytes.length,
        sha256: archive.sha256,
        mode: "monolithic",
        snapshotId,
        resumeOffset: resume && resume.snapshotId === snapshotId ? resume.offset : 0,
        release: async () => undefined,
      }),
      object: async function* () {},
    };

    let installedBytes: Buffer | null = null;
    const target: ReplicationTarget = {
      position: () => null,
      install: async (file) => {
        installedBytes = readFileSync(file);
      },
      apply: () => undefined,
      installObject: async () => undefined,
      project: async () => undefined,
    };

    await pair1.centerPeer.send({
      type: "replica.accept",
      centerBuildCommit: "test",
      taskEventShapeVersion: 1,
      capabilities: [SNAPSHOT_RESUME_CAPABILITY, SNAPSHOT_BINARY_WIRE_CAPABILITY],
    });
    await Promise.allSettled([
      runWalSender({ peer: pair1.centerPeer, source, slots, lease, signal: firstAbort.signal }),
      runWalReceiver({
        peer: wrappedEdgePeer1,
        repoId: archive.metadata.repoId,
        target,
        directory: edgeDir,
        quotaBytes: 64 * 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: firstAbort.signal,
      }),
    ]);
    assert.ok(seenFrames1.includes("replica.data.bin"));
    assert.equal(seenFrames1.includes("replica.data"), false);
    assert.equal(maxChunkBytes[0], REPLICATION_BINARY_CHUNK_BYTES);
    assert.equal(existsSync(path.join(snapshotsRoot, snapshotId, "archive.part")), true);

    // Phase 2: resume from persisted byte offset using binary wire framing.
    const secondAbort = new AbortController();
    let resumedFrom = -1;
    const pair2 = createWirePeerPair({
      onCenterToEdge: (frame) => {
        if (frame.type === "replica.backup") resumedFrom = frame.resumeOffset ?? 0;
      },
    });
    let currentPos: ReplicationPosition | null = null;
    const target2: ReplicationTarget = {
      position: () => currentPos,
      install: async (file) => {
        installedBytes = readFileSync(file);
        currentPos = archive.metadata.position;
      },
      apply: () => undefined,
      installObject: async () => undefined,
      project: async () => {
        secondAbort.abort(new Error("done"));
      },
    };
    await pair2.centerPeer.send({
      type: "replica.accept",
      centerBuildCommit: "test",
      taskEventShapeVersion: 1,
      capabilities: [SNAPSHOT_RESUME_CAPABILITY, SNAPSHOT_BINARY_WIRE_CAPABILITY],
    });
    await Promise.allSettled([
      runWalSender({ peer: pair2.centerPeer, source, slots, lease, signal: secondAbort.signal }),
      runWalReceiver({
        peer: pair2.edgePeer,
        repoId: archive.metadata.repoId,
        target: target2,
        directory: edgeDir,
        quotaBytes: 64 * 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: secondAbort.signal,
      }),
    ]);
    assert.ok(resumedFrom > 0);
    assert.deepEqual(installedBytes, archive.bytes);
  });

  test("legacy edge without Phase 3 capabilities receives JSON base64 replica.data and monolithic backup", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-legacy-compat-"));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    t.after(() => {
      slots.close();
      removeTempRepository(root);
    });

    const archive = makeTestArchive(path.join(root, "center-archive"), REPLICATION_CHUNK_BYTES + 500);
    const lease = slots.claim(
      { repoId: archive.metadata.repoId, nodeId: "legacy-edge" },
      archive.metadata.position.history,
    );
    const abort = new AbortController();

    const receivedFrames: ReplicationFrame[] = [];
    const pair = createWirePeerPair({
      onCenterToEdge: (frame) => {
        receivedFrames.push(frame);
      },
    });

    let requestedMode: string | undefined;
    const source: ReplicationSource = {
      read: () => null,
      wait: async () => undefined,
      acknowledged: async () => undefined,
      backup: async (_signal, _resume, opts) => {
        requestedMode = opts?.mode;
        return {
          metadata: archive.metadata,
          file: archive.file,
          size: archive.bytes.length,
          sha256: archive.sha256,
          mode: "monolithic",
          release: async () => undefined,
        };
      },
      object: async function* () {},
    };

    const sender = runWalSender({ peer: pair.centerPeer, source, slots, lease, signal: abort.signal });
    // Simulate legacy edge sending replica.start without capabilities.
    await pair.edgePeer.send({
      type: "replica.start",
      repoId: archive.metadata.repoId,
      position: null,
      edgeBuildCommit: "legacy",
      taskEventShapeVersion: 1,
    });
    const backup = await pair.edgePeer.receive(abort.signal);
    assert.equal(backup.type, "replica.backup");
    assert.equal(backup.objectsMode, undefined);
    const chunks: Buffer[] = [];
    for (;;) {
      const frame = await pair.edgePeer.receive(abort.signal);
      if (frame.type === "replica.backup.end") break;
      assert.equal(frame.type, "replica.data");
      chunks.push(Buffer.from(frame.data, "base64"));
    }
    assert.deepEqual(Buffer.concat(chunks), archive.bytes);
    assert.equal(requestedMode, undefined);
    assert.equal(
      receivedFrames.some((f) => f.type === "replica.data.bin" || f.type === "replica.objects.manifest"),
      false,
    );
    abort.abort(new Error("done"));
    await Promise.allSettled([sender]);
  });

  test("snapshot-object-pack/v1 reuses shared CAS objects after pointer reset without requesting blobs", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-obj-pack-"));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    t.after(() => {
      slots.close();
      removeTempRepository(root);
    });

    const obj1 = Buffer.from("already-present-object-content-1");
    const sha1 = createHash("sha256").update(obj1).digest("hex");
    const obj2 = randomBytes(128 * 1024);
    const sha2 = createHash("sha256").update(obj2).digest("hex");
    const blobs = new Map<string, Buffer>([
      [sha1, obj1],
      [sha2, obj2],
    ]);

    // Build a tiny split tar.gz (without objects/sha256/*) and objects.json manifest.
    const payloadDir = path.join(root, "center-payload");
    mkdirSync(path.join(payloadDir, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3"), { recursive: true });
    writeFileSync(path.join(payloadDir, "backup.json"), JSON.stringify({ ok: true }));
    const tarFile = path.join(root, "base.tar.gz");
    await tar.create({ file: tarFile, cwd: payloadDir, gzip: true, portable: true, strict: true }, [
      "backup.json",
      BASE_BACKUP_ARCHIVE_ROOT,
    ]);
    const tarBytes = readFileSync(tarFile);
    const tarSha = createHash("sha256").update(tarBytes).digest("hex");
    const manifestEntries: readonly BaseBackupObjectEntry[] = [
      { sha256: sha1, size: obj1.length },
      { sha256: sha2, size: obj2.length },
    ];

    const metadata: BaseBackupMetadata = {
      schema: "fleet-basebackup/v3",
      readerProfile: { personId: "owner", nodeId: "edge-one" },
      repoId: "repo-dedup-test",
      position: { history: "hist-dedup", sequence: 7, revision: 7 },
      ledgerGeneration: 3,
      projectionSchema: 1,
    };

    // Simulate a reset current.json while keeping both immutable objects in the view-level CAS.
    const edgeViewRoot = path.join(root, "edge-view");
    const edgeDir = path.join(edgeViewRoot, "staging");
    for (const [sha, bytes] of blobs) {
      const objectPath = path.join(edgeViewRoot, "objects", "sha256", sha.slice(0, 2), sha.slice(2));
      mkdirSync(path.dirname(objectPath), { recursive: true });
      writeFileSync(objectPath, bytes);
    }

    const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge-one" }, metadata.position.history);

    const requestedObjects: string[] = [];
    const wantedFromEdge: string[][] = [];
    const activities: Array<{ phase: string; bytesSent?: number; totalBytes?: number; objectsSent?: number }> = [];
    const pair = createWirePeerPair({
      onEdgeToCenter: (frame) => {
        if (frame.type === "replica.objects.want") wantedFromEdge.push([...frame.sha256s]);
      },
    });

    const abort = new AbortController();
    const source: ReplicationSource = {
      read: () => null,
      wait: async () => undefined,
      acknowledged: async () => undefined,
      backup: async (_signal, _resume, opts) => {
        assert.equal(opts?.mode, "split");
        return {
          metadata,
          file: tarFile,
          size: tarBytes.length,
          sha256: tarSha,
          mode: "split",
          objects: manifestEntries,
          objectCount: manifestEntries.length,
          snapshotId: "snap-pack-001",
          resumeOffset: 0,
          release: async () => undefined,
        };
      },
      object: async function* (sha256) {
        requestedObjects.push(sha256);
        yield blobs.get(sha256)!;
      },
    };

    let installedObj1: Buffer | null = null;
    let installedObj2: Buffer | null = null;
    const target: ReplicationTarget = {
      position: () => null,
      install: async (_file, _meta, _size, _sha, installOpts) => {
        assert.ok(installOpts?.stagedObjectsDir);
        installedObj1 = readFileSync(path.join(installOpts.stagedObjectsDir, sha1.slice(0, 2), sha1.slice(2)));
        installedObj2 = readFileSync(path.join(installOpts.stagedObjectsDir, sha2.slice(0, 2), sha2.slice(2)));
      },
      apply: () => undefined,
      installObject: async () => undefined,
      project: async () => {
        abort.abort(new Error("done"));
      },
    };

    await pair.centerPeer.send({
      type: "replica.accept",
      centerBuildCommit: "test",
      taskEventShapeVersion: 1,
      capabilities: [
        SNAPSHOT_RESUME_CAPABILITY,
        SNAPSHOT_BINARY_WIRE_CAPABILITY,
        SNAPSHOT_OBJECT_PACK_CAPABILITY,
        OBJECT_SYNC_PIPELINE_CAPABILITY,
      ],
    });

    await Promise.allSettled([
      runWalSender({
        peer: pair.centerPeer,
        source,
        slots,
        lease,
        signal: abort.signal,
        onActivity: (phase, progress) => activities.push({ phase, ...progress }),
      }),
      runWalReceiver({
        peer: pair.edgePeer,
        repoId: metadata.repoId,
        target,
        directory: edgeDir,
        quotaBytes: 64 * 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: abort.signal,
      }),
    ]);

    // Existing shared CAS objects survive a missing pointer, so the replacement generation requests no blobs.
    assert.deepEqual(wantedFromEdge, [[]]);
    assert.deepEqual(requestedObjects, []);
    assert.deepEqual(installedObj1, obj1);
    assert.deepEqual(installedObj2, obj2);
    assert.ok(activities.some((activity) => activity.phase === "installing_backup"));
    assert.equal(
      activities.some((activity) => activity.phase === "sending_objects"),
      false,
    );
    assert.equal(
      existsSync(path.join(edgeDir, "snapshots", "snap-pack-001", "archive.part")),
      false,
      "verified archive.part is released after installation",
    );
    assert.equal(SNAPSHOT_BINARY_WIRE_CAPABILITY, "snapshot-binary-wire/v1");
    assert.equal(SNAPSHOT_OBJECT_PACK_CAPABILITY, "snapshot-object-pack/v1");
    assert.equal(SNAPSHOT_RESUME_CAPABILITY, "snapshot-resume/v1");
  });
});

// --- Consolidated from snapshot-resume.integration.test.ts ---
describe("snapshot-resume", () => {
  const cases = createSnapshotResumeCases();
  test("walsender and walreceiver resume interrupted snapshot transfer from persisted byte offset", cases.case0);
  test("resume-only admission rejection preserves the existing replica", cases.case1);
  test(
    "authorization recovery clears quarantine after handshake and resumes the original WAL position without basebackup",
    cases.case2,
  );
  test("walsender falls back to offset 0 with new snapshotId when requested snapshot is missing/expired", cases.case3);
  test(
    "center reloads pinned snapshot across restart and resumes edge download from persisted offset",
    { timeout: 120_000 },
    cases.case4,
  );
  test(
    "PG-backed Fleet center started via startCenter ignores leftover SQLite generation, slots, and snapshot pins",
    { timeout: 180_000 },
    cases.case5,
  );
  test("walsender retains history-divergence fence when archive history differs from lease history", cases.case6);
});

// --- Consolidated from read-cost-observability.integration.test.mjs ---
describe("read-cost-observability", () => {
  const cases = createReadCostObservabilityCases();
  test("G38 excludes observer SQL after the legacy G1 probe is already installed", cases.platform, cases.case0);
  test("G38 observes SQLite internal filtered and aggregate scans at constant result k", cases.platform, cases.case1);
  test("G38 archive maintenance executes every deferred compaction reader", cases.platform, cases.case2);
  test("G38 deferred compaction audit rejects quadratic whole-stream revisits", cases.platform, cases.case3);
  test(
    "G38 DM-03 sparse date-window audit export cost stays bounded as non-matching revision gap grows 10x (full-day, narrow intra-day, and >32-day wide)",
    cases.platform,
    cases.case4,
  );
});
