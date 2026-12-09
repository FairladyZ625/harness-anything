// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import { connectRepoWriterHost } from "../src/daemon-host/repo-writer-host.ts";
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
