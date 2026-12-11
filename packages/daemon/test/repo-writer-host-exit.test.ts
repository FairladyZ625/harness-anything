// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import { connectRepoWriterHost, repoOrchestrationShardIndex } from "../src/daemon-host/repo-writer-host.ts";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { openWriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoWriterBootstrapV1, RepoWriterRequestV1 } from "../src/daemon-host/repo-writer-protocol.ts";

function makeBaseInput(postgres: boolean, suffix = "") {
  return {
    repoId: workspaceId(`writer-host-exit-${postgres ? "pg" : "sqlite"}${suffix}`),
    rootDir: canonicalRoot(process.cwd()),
    ownerId: "test",
    ...(postgres
      ? {
          storage: {
            backend: "postgres" as const,
            connectionString: "postgres://test",
            authorityConnectionString: "postgres://test",
          },
        }
      : {}),
  };
}

function makeBootstrap(input: ReturnType<typeof makeBaseInput>): RepoWriterBootstrapV1 {
  return {
    schema: "harness-repo-writer-bootstrap/v1",
    protocolVersion: 1,
    readyWatchdogState: new SharedArrayBuffer(8),
    config: {
      ...input,
      writerGeneration: 1,
    },
    capabilities: {
      runtimeInstanceScheduling: false,
      channelOutbound: false,
      canonicalStore: false,
      now: false,
      killpoint: false,
      shouldStop: false,
      runtimeInstances: false,
      fleetRuntimeInstances: false,
      authorizationCenter: false,
      identitySession: false,
      prepareRuntimeLaunch: false,
      reclaimRuntimeTempDirectory: false,
      listRuntimeTempSessionIds: false,
      reclaimSettledRuntimeTempDirectories: false,
      prepareDaemonGitEnvironment: false,
      runtimeLaunch: false,
      runtimeSignal: false,
    },
  };
}

class OrchestrationHostMock extends EventEmitter {
  terminated = 0;
  readonly posted: unknown[] = [];
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated += 1;
    for (const item of this.posted) {
      const port = (item as { port?: { close?: () => void } } | null)?.port;
      port?.close?.();
    }
    this.emit("exit", 0);
    return Promise.resolve(0);
  }
}

class OrchestrationBackedWriter extends EventEmitter {
  readonly writes: RepoWriterRequestV1[] = [];
  terminated = 0;
  posted = Promise.withResolvers<void>();
  private readonly autoRespond: boolean;

  constructor(autoRespond: boolean) {
    super();
    this.autoRespond = autoRespond;
    this.on("orchestration-post", (message: RepoWriterRequestV1 | { schema: string; requestId: string }) => {
      this.#handlePosted(message);
    });
  }

  postMessage(message: RepoWriterRequestV1 | { schema: string; requestId: string }) {
    this.#handlePosted(message);
  }

  #handlePosted(message: RepoWriterRequestV1 | { schema: string; requestId: string }) {
    if (message.schema === "harness-repo-writer-control/v1") {
      this.emit("message", {
        schema: "harness-repo-writer-receipt/v1",
        requestId: message.requestId,
        outcome: "ok",
        value: null,
      });
      return;
    }
    if (message.schema === "harness-repo-writer-request/v1") {
      this.writes.push(message as RepoWriterRequestV1);
      this.posted.resolve();
      if (this.autoRespond) {
        this.emit("message", {
          schema: "harness-repo-writer-receipt/v1",
          requestId: message.requestId,
          outcome: "ok",
          value: { outcome: "applied", opId: "op-recovered" },
        });
      }
    }
  }

  terminate() {
    this.terminated += 1;
    if (this.terminated === 1) this.emit("exit", 1);
    return Promise.resolve(1);
  }

  unref() {}
}

test("connectRepoWriterHost emits error and terminates writer on unexpected orchestration host exit (dedicated & shared)", () => {
  for (const postgres of [false, true]) {
    const input = makeBaseInput(postgres, "-unexpected");
    const writer = new OrchestrationBackedWriter(false);
    const hostMock = new OrchestrationHostMock();
    const errors: Error[] = [];
    writer.on("error", (error: Error) => errors.push(error));

    connectRepoWriterHost(writer as unknown as Worker, makeBootstrap(input), {
      createHost: () => hostMock as unknown as Worker,
    });

    // Simulate orchestration worker crashing with OOM / exit(137) without emitting "error".
    hostMock.emit("exit", 137);
    assert.equal(errors.length, 1);
    assert.equal((errors[0] as Error & { code?: string }).code, "repo_orchestration_exited");
    assert.equal(writer.terminated, 1, "writer must be terminated when orchestration host exits");

    // On shared SQLite mode, the dead module-level host must have been cleared so the next connect spawns a fresh host.
    if (!postgres) {
      const nextWriter = new OrchestrationBackedWriter(false);
      const nextHostMock = new OrchestrationHostMock();
      let spawnedCount = 0;
      connectRepoWriterHost(nextWriter as unknown as Worker, makeBootstrap(makeBaseInput(false, "-reconnected")), {
        createHost: () => {
          spawnedCount += 1;
          return nextHostMock as unknown as Worker;
        },
      });
      assert.equal(spawnedCount, 1, "shared orchestration host reference must be cleared after exit");
      nextWriter.emit("exit", 0);
    }
  }
});

test("connectRepoWriterHost suppresses host exit handling during normal writer shutdown", () => {
  const input = makeBaseInput(true, "-normal-close");
  const writer = new OrchestrationBackedWriter(false);
  const hostMock = new OrchestrationHostMock();
  const errors: Error[] = [];
  writer.on("error", (error: Error) => errors.push(error));

  connectRepoWriterHost(writer as unknown as Worker, makeBootstrap(input), {
    createHost: () => hostMock as unknown as Worker,
  });

  // Normal writer exit terminates currentHost; hostMock's resulting "exit" must NOT emit an error on writer.
  writer.emit("exit", 0);
  assert.equal(hostMock.terminated, 1);
  assert.equal(errors.length, 0);
});

test("openWriterSupervisor fails in-flight request, resets queue, and recovers when orchestration host exits mid-write", async () => {
  const input = makeBaseInput(true, "-supervisor");
  const writers: OrchestrationBackedWriter[] = [];
  const hosts: OrchestrationHostMock[] = [];

  const supervisor = await openWriterSupervisor(input, {
    connectHost: (candidate, bootstrap) =>
      connectRepoWriterHost(candidate, bootstrap, {
        createHost: () => {
          const mock = new OrchestrationHostMock();
          hosts.push(mock);
          return mock as unknown as Worker;
        },
      }),
    createWorker: (_url, workerOptions) => {
      const writer = new OrchestrationBackedWriter(writers.length > 0);
      writers.push(writer);
      // connectHost is only called by openWriterSupervisor when candidate instanceof Worker; wire it directly here
      // so the test exercises the exact connectRepoWriterHost <-> openWriterSupervisor recovery loop.
      connectRepoWriterHost(writer as unknown as Worker, workerOptions.workerData, {
        createHost: () => {
          const mock = new OrchestrationHostMock();
          hosts.push(mock);
          return mock as unknown as Worker;
        },
      });
      queueMicrotask(() => {
        writer.emit("message", {
          schema: "harness-repo-writer-status/v1",
          kind: "ready",
          stagedWriteSlot: false,
          status: { ...input, state: "attached", generation: writers.length, queueDepth: 0 },
        });
      });
      return writer as unknown as Worker;
    },
  });

  try {
    const first = supervisor.request("run", { opId: "op-inflight-during-host-exit" });
    await writers[0]!.posted.promise;

    hosts[0]!.emit("exit", 1);
    await assert.rejects(first, { code: "repo_orchestration_exited" });
    assert.ok(writers[0]!.terminated >= 1);

    const recovered = await supervisor.request<{ outcome: string; opId: string }>("run", {
      opId: "op-after-recovery",
    });
    assert.equal(recovered.outcome, "applied");
    assert.equal(writers.length, 2);
    assert.equal(hosts.length, 2);
  } finally {
    await supervisor.close();
  }
});

test("connectRepoWriterHost shards SQLite repositories across the bounded 4-thread pool and closes all shards cleanly", () => {
  const shardCount = daemonRuntimePolicy.defaultValue.daemon.sqliteOrchestrationShardCount;
  assert.equal(shardCount, 4);

  // Pick distinct repoIds covering every shard index in [0, shardCount).
  const repoIdsByShard = new Map<number, string[]>();
  for (let i = 0; i < 200; i += 1) {
    const id = `shard-pool-repo-${i}`;
    const shard = repoOrchestrationShardIndex(id);
    assert.ok(shard >= 0 && shard < shardCount, `shard ${shard} out of bounds`);
    assert.equal(repoOrchestrationShardIndex(id), shard, "repoId shard mapping must be deterministic");
    const bucket = repoIdsByShard.get(shard) ?? [];
    if (bucket.length < 2) {
      bucket.push(id);
      repoIdsByShard.set(shard, bucket);
    }
    if (repoIdsByShard.size === shardCount && [...repoIdsByShard.values()].every((items) => items.length === 2)) break;
  }
  assert.equal(repoIdsByShard.size, shardCount, "distinct SQLite repoIds must distribute across all 4 shards");

  const hosts: OrchestrationHostMock[] = [];
  const writersByShard = new Map<number, OrchestrationBackedWriter[]>();
  const hostByShard = new Map<number, OrchestrationHostMock>();

  for (const [shard, ids] of repoIdsByShard.entries()) {
    const shardWriters: OrchestrationBackedWriter[] = [];
    for (const id of ids) {
      const writer = new OrchestrationBackedWriter(false);
      let assignedHost: OrchestrationHostMock | undefined;
      connectRepoWriterHost(
        writer as unknown as Worker,
        makeBootstrap({ ...makeBaseInput(false), repoId: workspaceId(id) }),
        {
          createHost: () => {
            const mock = new OrchestrationHostMock();
            hosts.push(mock);
            assignedHost = mock;
            return mock as unknown as Worker;
          },
        },
      );
      if (assignedHost !== undefined) hostByShard.set(shard, assignedHost);
      shardWriters.push(writer);
    }
    writersByShard.set(shard, shardWriters);
  }

  // Same-shard repos share one host; 8 repos across 4 shards spawn exactly 4 hosts (1 per shard).
  assert.equal(hosts.length, shardCount, "pool must spawn at most one shared orchestration worker per shard");
  assert.equal(new Set(hostByShard.values()).size, shardCount, "each shard must have an independent host");

  // Reconnecting the same repoId reuses its existing shard host (0 new spawns).
  const sameRepoId = repoIdsByShard.get(0)![0]!;
  const sameRepoWriter = new OrchestrationBackedWriter(false);
  let extraSpawns = 0;
  connectRepoWriterHost(
    sameRepoWriter as unknown as Worker,
    makeBootstrap({ ...makeBaseInput(false), repoId: workspaceId(sameRepoId) }),
    {
      createHost: () => {
        extraSpawns += 1;
        return new OrchestrationHostMock() as unknown as Worker;
      },
    },
  );
  assert.equal(extraSpawns, 0, "same repoId must keep single-owner thread affinity to its shard");
  writersByShard.get(0)!.push(sameRepoWriter);

  // Closing one writer on a shard with multiple repos does not terminate that shard's host.
  const shard0Writers = writersByShard.get(0)!;
  shard0Writers.pop()!.emit("exit", 0);
  assert.equal(hostByShard.get(0)!.terminated, 0, "shard host must stay alive while other repos use it");

  // Unexpected exit of shard 1's host only clears shard 1 and does not affect shards 0, 2, 3.
  const shard1Errors: Error[] = [];
  for (const w of writersByShard.get(1)!) w.on("error", (error: Error) => shard1Errors.push(error));
  hostByShard.get(1)!.emit("exit", 137);
  assert.equal(shard1Errors.length, writersByShard.get(1)!.length);
  assert.equal(hostByShard.get(0)!.terminated, 0);
  assert.equal(hostByShard.get(2)!.terminated, 0);
  assert.equal(hostByShard.get(3)!.terminated, 0);

  // Reconnecting the exact same repoId on crashed shard 1 spawns a fresh host cleanly.
  const recoveredShard1Writer = new OrchestrationBackedWriter(false);
  const recoveredShard1Host = new OrchestrationHostMock();
  let shard1Respawns = 0;
  connectRepoWriterHost(
    recoveredShard1Writer as unknown as Worker,
    makeBootstrap({ ...makeBaseInput(false), repoId: workspaceId(repoIdsByShard.get(1)![0]!) }),
    {
      createHost: () => {
        shard1Respawns += 1;
        return recoveredShard1Host as unknown as Worker;
      },
    },
  );
  assert.equal(shard1Respawns, 1, "reconnecting same repoId after shard crash must spawn a fresh shard host");
  recoveredShard1Writer.emit("exit", 0);
  assert.equal(recoveredShard1Host.terminated, 1);

  // Shutting down all remaining writers closes every shard cleanly with 0 leaked workers.
  for (const [shard, shardWriters] of writersByShard.entries()) {
    if (shard === 1) continue;
    for (const w of shardWriters) w.emit("exit", 0);
    assert.equal(hostByShard.get(shard)!.terminated, 1, `shard ${shard} host must terminate on final writer exit`);
  }
});
