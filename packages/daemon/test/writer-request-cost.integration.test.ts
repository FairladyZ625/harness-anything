// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { policyTestCenter, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { makeTaskEventReader } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { openWriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";
import { openBootstrappedRepoCell } from "./repo-settings.fixture.ts";
import { actor, initRepo } from "./task-surface.fixtures.ts";
import { probedOrchestrationHost } from "./fixtures/orchestration-probe.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const openProbe = new URL("./fixtures/writer-epoch-open-probe.mjs", import.meta.url).href;

test("production writer requests open the epoch database once and never block on the host clock", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-writer-request-cost-")),
    repoId = workspaceId("writer-request-cost"),
    stateRoot = path.join(parent, "writer-epochs"),
    epochOpens: unknown[] = [],
    blockingCalls: string[] = [];
  let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined;
  try {
    mkdirSync(path.join(parent, "repo"));
    const rootDir = canonicalRoot(path.join(parent, "repo"));
    initRepo(rootDir);
    const authority = openPersistentWriterEpoch({ stateRoot, holderId: "writer-request-cost" }),
      lease = authority.acquire(repoId);
    authority.close();
    const fence = {
      schema: "harness-writer-epoch-fence/v1" as const,
      stateRoot,
      repoId,
      epoch: lease.epoch,
      holderId: lease.holderId,
    };
    await (
      await openBootstrappedRepoCell({
        repoId,
        rootDir,
        ownerId: "writer-request-seed",
        defaultWriterEpochFence: fence,
      })
    ).close();
    supervisor = await openWriterSupervisor(
      // Production configuration: no injected clock, so the writer must read its own.
      {
        repoId,
        rootDir,
        ownerId: "writer-request-cost",
        defaultWriterEpochFence: fence,
        authorizationCenter: policyTestCenter,
      },
      {
        createWorker: (url, options) => {
          const worker = new Worker(url, { ...options, execArgv: [...options.execArgv, "--import", openProbe] });
          worker.on(
            "message",
            (message: { readonly schema?: string; readonly capability?: string; sync?: unknown }) => {
              if (message?.schema === "writer-epoch-open-probe/v1") epochOpens.push(message);
              else if (message?.schema === "writer-physical-capability-probe/v1")
                blockingCalls.push(String(message.capability));
            },
          );
          return worker;
        },
      },
    );
    const binding = withPolicyGroup(
        { actor, source: "local" as const, writerEpoch: fence.epoch, writerEpochFence: fence },
        "contributor",
      ),
      opIds: string[] = [],
      startedAt = Date.now();
    for (const taskId of ["task_request_cost_a", "task_request_cost_b"]) {
      const receipt = await supervisor.request<{ readonly outcome: string; readonly opId: string }>(
        "run",
        { action: { kind: "task-create", taskId, title: "Writer request cost" } },
        binding,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      opIds.push(receipt.opId);
    }
    assert.equal(epochOpens.length, 1, "per-request and append-fence checks must share one epoch handle");
    assert.deepEqual(blockingCalls, [], "a write must not block the writer thread on a host round trip");
    const ledger = makeTaskEventReader({ repoId, rootDir }),
      completedAt = Date.now();
    try {
      for (const opId of opIds) {
        const occurredAt = Date.parse(String(ledger.readEvent(opId)?.occurredAt));
        assert.ok(
          occurredAt >= startedAt - 1_000 && occurredAt <= completedAt,
          "the writer stamps events with its own clock, not one in the future",
        );
      }
    } finally {
      await ledger.drain();
    }
  } finally {
    await supervisor?.close();
    removeTempRepository(parent);
  }
});

test("the native Writer probe reports a forbidden synchronous capability post", async () => {
  const worker = new Worker(
    new URL(
      `data:text/javascript,${encodeURIComponent('import { parentPort } from "node:worker_threads"; parentPort.postMessage({schema:"harness-repo-writer-capability-call/v1",capability:"now",sync:{}});')}`,
    ),
    { execArgv: ["--import", openProbe] },
  );
  const messages: { schema?: string; capability?: string }[] = [];
  worker.on("message", (message) => messages.push(message));
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
  assert.ok(
    messages.some(
      (message) => message.schema === "writer-physical-capability-probe/v1" && message.capability === "now",
    ),
  );
});

const sabProbe = new URL("./fixtures/writer-sab-allocation-probe.mjs", import.meta.url).href;

test("host sync capability round trips reuse one shared buffer pair for the orchestration lifetime", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-writer-sab-cost-")),
    repoId = workspaceId("writer-sab-cost"),
    stateRoot = path.join(parent, "writer-epochs"),
    sabAllocations: number[] = [],
    syncCalls: string[] = [];
  let clock = Date.parse("2026-09-13T00:00:00.000Z");
  let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined;
  try {
    mkdirSync(path.join(parent, "repo"));
    const rootDir = canonicalRoot(path.join(parent, "repo"));
    initRepo(rootDir);
    const authority = openPersistentWriterEpoch({ stateRoot, holderId: "writer-sab-cost" }),
      lease = authority.acquire(repoId);
    authority.close();
    const fence = {
      schema: "harness-writer-epoch-fence/v1" as const,
      stateRoot,
      repoId,
      epoch: lease.epoch,
      holderId: lease.holderId,
    };
    await (
      await openBootstrappedRepoCell({
        repoId,
        rootDir,
        ownerId: "writer-sab-seed",
        defaultWriterEpochFence: fence,
      })
    ).close();
    supervisor = await openWriterSupervisor(
      // Injected clock capabilities live in the orchestration host, outside the canonical Writer.
      {
        repoId,
        rootDir,
        ownerId: "writer-sab-cost",
        authorizationCenter: policyTestCenter,
        defaultWriterEpochFence: fence,
        now: () => new Date((clock += 1_000)).toISOString(),
      },
      {
        createWorker: (url, options) => {
          const worker = new Worker(url, { ...options, execArgv: [...options.execArgv, "--import", sabProbe] });
          worker.on(
            "message",
            (message: {
              readonly schema?: string;
              readonly capability?: string;
              readonly byteLength?: number;
              sync?: unknown;
            }) => {
              if (message?.schema === "writer-sab-allocation-probe/v1") sabAllocations.push(Number(message.byteLength));
              else if (message?.schema === "harness-repo-writer-capability-call/v1" && message.sync)
                syncCalls.push(String(message.capability));
            },
          );
          return worker;
        },
        connectHost: probedOrchestrationHost((options) => ({
          ...options,
          execArgv: [...(options.execArgv ?? []), "--import", sabProbe],
        })),
      },
    );
    const binding = withPolicyGroup(
      { actor, source: "local" as const, writerEpoch: fence.epoch, writerEpochFence: fence },
      "contributor",
    );
    for (const taskId of ["task_sab_a", "task_sab_b", "task_sab_c"]) {
      const receipt = await supervisor.request<{ readonly outcome: string }>(
        "run",
        { action: { kind: "task-create", taskId, title: "SAB reuse" } },
        binding,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    }
    assert.ok(
      syncCalls.length >= 3,
      `expected the injected clock to cross the fence per write, saw ${syncCalls.length}`,
    );
    // One 1 MiB response buffer serves every round trip: the writer thread blocks in Atomics.wait
    // while the supervisor overwrites the shared bytes, so calls never overlap. (The 8-byte state
    // cell is reused too, but 8-byte SABs are not uniquely attributable here — the kernel's local
    // VCS bridge allocates its own.)
    assert.equal(sabAllocations.filter((byteLength) => byteLength === 1024 * 1024).length, 1);
  } finally {
    await supervisor?.close();
    removeTempRepository(parent);
  }
});
