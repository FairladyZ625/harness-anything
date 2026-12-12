// harness-test-tier: fast
/**
 * Deterministic structural anti-regression suite locking Wave A/B/C SLO invariants
 * (S1–S6 + PR #5115) under Decision dec_25C40712521008951E7EBDF56B.
 *
 * ZERO flaky wall-clock latency assertions — every invariant is locked via deterministic
 * counters, SQLite EXPLAIN QUERY PLAN, dispatch counts, and WeakMap serialization checks.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import type { DaemonTaskSnapshotListResult } from "@harness-anything/application/internal/queries/task-query-types.ts";
import {
  buildEntityKindCatalog,
  buildVerticalDeclarationRead,
  type DecisionListFilters,
  type DecisionProjectionRow,
  type EntityKindCatalogV1,
  type ScheduleV1,
  type TaskLifecycleSnapshot,
  type TaskProjection,
  type TaskRelationProjectionRead,
} from "@harness-anything/kernel";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { decodeVerticalDefinition } from "@harness-anything/kernel/schemas";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { validateTaskV2, type TaskV2 } from "@harness-anything/kernel/internal/domain/task.ts";
import { summarizeWorkspace } from "@harness-anything/kernel/internal/domain/workspace-summary.ts";
import { defaultAssets } from "@harness-anything/preset/internal/preset-resolver-common";
import { makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { defaultLifecycleTaskProjectionPath, taskProjectionSchemaVersion } from "@harness-anything/storage/projection";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import {
  agentRuntimeTokenUsageHandler,
  readAgentRuntimeTokenUsage,
  validateAgentRuntimeTokenUsage,
} from "../src/daemon-host/agent-runtime-token-usage.ts";
import type { DaemonHostApiContext } from "../src/daemon-host/daemon-host-context.ts";
import { hostCodedError } from "../src/daemon-host/daemon-host-errors.ts";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import { openDaemonHost, type DaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  completeDecisionListReadiness,
  createDecisionReadinessCache,
  type AsyncDecisionReadinessGitRunner,
} from "../src/daemon-host/decision-readiness-async.ts";
import { appendRuntimeWorkerRecord, openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { readHomeOverview, type HomeOverviewContext } from "../src/daemon-host/home/home-overview-read.ts";
import type { RepoHomeSummary } from "../src/daemon-host/home/home-overview-types.ts";
import type { DaemonDecisionListResult } from "../src/daemon-host/protocol/daemon-protocol-results.ts";
import { encodeJsonRpcFrame, preSerializedResultJsonOf } from "../src/daemon-host/protocol/json-rpc-encoding.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { createRepoCellApi, repoCellSynchronousRead } from "../src/daemon-host/repo-cell-api.ts";
import { dispatchRead } from "../src/daemon-host/repo-cell-command.ts";
import type { RepoCell, RepoCellApiContext, RepoCellStatus } from "../src/daemon-host/repo-cell-types.ts";
import { repoCellTaskQueryJudgmentsFor } from "../src/daemon-host/repo-cell.ts";
import { openRepoReadClient, REPO_READ_WORKERS } from "../src/daemon-host/repo-read-pool.ts";
import {
  closeAllRepoReadRuntimes,
  executeRepoReadRequest,
  SQLITE_READ_RUNTIME_CACHE_CAPACITY,
} from "../src/daemon-host/repo-read-worker.ts";
import {
  REPO_WRITER_PROTOCOL_VERSION,
  serializeWriterError,
  type RepoReadPayload,
  type RepoWriterRequestV1,
} from "../src/daemon-host/repo-writer-protocol.ts";
import { makeScheduleScheduler } from "../src/daemon-host/schedule-scheduler.ts";
import { makeTaskQueryReadModel } from "../src/daemon-host/task-query-read.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { createRepoWatermarkReadCache, isWatermarkCachedReadMethod } from "../src/daemon-host/watermark-read-cache.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { lifecycleReadForSync } from "./dispatch-lifecycle-read.fixtures.ts";
import { deliveryRepository } from "./fixtures/task-delivery-repository.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

class MockLruPoolWorker extends EventEmitter {
  readonly lru = new Map<string, string>();
  opens = 0;
  hits = 0;
  misses = 0;
  readonly closes: string[] = [];
  hold = false;
  readonly held: RepoWriterRequestV1[] = [];
  ref() {}
  unref() {}
  ready() {
    this.emit("message", {
      schema: "harness-repo-writer-status/v1",
      protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
      kind: "attach-progress",
    });
  }
  postMessage(request: RepoWriterRequestV1) {
    if (this.hold) {
      this.held.push(request);
      return;
    }
    this.reply(request);
  }
  reply(request: RepoWriterRequestV1) {
    const payload = request.payload as RepoReadPayload;
    if (payload.method === "closeReader" && payload.readerId) {
      if (this.lru.delete(payload.readerId)) this.closes.push(payload.config.repoId);
    } else if (payload.method === "close") {
      for (const repoId of this.lru.values()) this.closes.push(repoId);
      this.lru.clear();
    } else if (payload.readerId) {
      if (this.lru.has(payload.readerId)) {
        const repoId = this.lru.get(payload.readerId)!;
        this.lru.delete(payload.readerId);
        this.lru.set(payload.readerId, repoId);
        this.hits += 1;
      } else {
        this.misses += 1;
        while (this.lru.size >= SQLITE_READ_RUNTIME_CACHE_CAPACITY) {
          const oldest = this.lru.keys().next().value!;
          this.closes.push(this.lru.get(oldest)!);
          this.lru.delete(oldest);
        }
        this.lru.set(payload.readerId, payload.config.repoId);
        this.opens += 1;
      }
    }
    queueMicrotask(() =>
      this.emit("message", { requestId: request.requestId, outcome: "ok", value: payload.config.repoId }),
    );
  }
  release() {
    this.hold = false;
    this.held.splice(0).forEach((req) => this.reply(req));
  }
  async terminate() {
    return 0;
  }
}

class InProcessReadWorker extends EventEmitter {
  readDispatches = 0;
  private readonly createRuntime: Parameters<typeof executeRepoReadRequest>[1];
  constructor(createRuntime: Parameters<typeof executeRepoReadRequest>[1]) {
    super();
    this.createRuntime = createRuntime;
  }
  ref() {}
  unref() {}
  postMessage(request: RepoWriterRequestV1) {
    const payload = request.payload as { readonly method?: string };
    if (payload.method !== "close" && payload.method !== "closeReader") this.readDispatches += 1;
    void executeRepoReadRequest(request, this.createRuntime)
      .then((value) => {
        this.emit("message", {
          schema: "harness-repo-writer-receipt/v1",
          protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
          requestId: request.requestId,
          outcome: "ok",
          value,
        });
      })
      .catch((error) => {
        this.emit("message", {
          schema: "harness-repo-writer-receipt/v1",
          protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
          requestId: request.requestId,
          outcome: "error",
          error: serializeWriterError(error),
        });
      });
  }
  terminate() {
    this.emit("exit", 0);
    return Promise.resolve(0);
  }
}

function makePrincipalAuth(personId: string): DaemonAuthenticationContext {
  return {
    transportKind: "unix-socket",
    unixSocketOwnerBoundary: { ownerUid: 501, source: "unix-socket-filesystem-owner-boundary" },
    oidcPrincipal: {
      provider: {} as never,
      personId,
      subject: `sub:${personId}`,
      azp: "harness-cli",
      scopes: ["openid", "profile"],
      expiresAt: Date.now() + 60_000,
      accessToken: `tok:${personId}`,
      authority: { url: "http://127.0.0.1:8080" },
    },
  };
}

function makeAttachedStatus(repoId: string, overrides: Partial<RepoCellStatus> = {}): RepoCellStatus {
  return {
    repoId,
    rootDir: `/synthetic/${repoId}`,
    mode: "local",
    state: "attached",
    projectionReadable: true,
    generation: 1,
    queueDepth: 0,
    projectionWatermark: 10,
    ledgerRevision: 10,
    lastError: null,
    causeClass: null,
    recoveryMs: 0,
    materialization: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Invariant 1 (S1): Multi-Repo Read Pool LRU & Affinity & Clean closeReader
// ---------------------------------------------------------------------------
test("SLO Invariant 1 (S1): 26-repo affinity pool keeps >=95% warm hit rate on 8-repo working set and cleanly releases on closeReader", async () => {
  assert.equal(SQLITE_READ_RUNTIME_CACHE_CAPACITY, storageReadPolicy.defaultValue.readRuntimeCache.sqliteMaxPerWorker);
  assert.equal(SQLITE_READ_RUNTIME_CACHE_CAPACITY, 8);
  assert.equal(REPO_READ_WORKERS, 4);

  const workers: MockLruPoolWorker[] = [];
  const factory = () => {
    const worker = new MockLruPoolWorker();
    workers.push(worker);
    queueMicrotask(() => worker.ready());
    return worker as unknown as Worker;
  };

  const repoCount = 26;
  const clients = Array.from({ length: repoCount }, (_, index) =>
    openRepoReadClient(
      {
        repoId: `slo-s1-repo-${String(index).padStart(2, "0")}` as never,
        rootDir: `/synthetic/slo-s1-${index}` as never,
        ownerId: "slo-s1-test",
      },
      factory,
    ),
  );

  try {
    // Boot all 4 read workers concurrently.
    await Promise.all(clients.slice(0, REPO_READ_WORKERS).map((c) => c.request("read", ["repo.tasks.list", {}])));
    assert.equal(workers.length, REPO_READ_WORKERS);

    // Warm all 26 synthetic repos (26 <= 4 * 8 = 32 total LRU slots across 4 workers).
    for (let i = REPO_READ_WORKERS; i < repoCount; i += 1) {
      await clients[i]!.request("read", ["repo.tasks.list", {}]);
    }
    const opensAfterWarmup = workers.reduce((sum, w) => sum + w.opens, 0);
    assert.equal(opensAfterWarmup, repoCount, "26 repos should open once each across 4x8=32 bounded LRU slots");

    // Repeated warm reads across an 8-repo hot working set must achieve >=95% hit rate with 0 cold rebuild churn.
    const hitsBefore = workers.reduce((sum, w) => sum + w.hits, 0);
    const missesBefore = workers.reduce((sum, w) => sum + w.misses, 0);
    const workingSet = clients.slice(0, 8);
    const hotReads = 240;
    for (let i = 0; i < hotReads; i += 1) {
      await workingSet[i % workingSet.length]!.request("read", ["repo.tasks.list", {}]);
    }
    const hitsDelta = workers.reduce((sum, w) => sum + w.hits, 0) - hitsBefore;
    const missesDelta = workers.reduce((sum, w) => sum + w.misses, 0) - missesBefore;
    const opensDelta = workers.reduce((sum, w) => sum + w.opens, 0) - opensAfterWarmup;
    const hitRate = hitsDelta / (hitsDelta + missesDelta);
    assert.equal(opensDelta, 0, "zero cold reader rebuild churn during warm 8-repo working set reads");
    assert.ok(hitRate >= 0.95, `expected warm hit rate >= 95%, got ${(hitRate * 100).toFixed(2)}%`);

    // Force repo-00 onto a second slot via concurrent overflow, then verify close() broadcasts closeReader everywhere.
    const primarySlot = workers.find((w) => [...w.lru.values()].includes("slo-s1-repo-00"))!;
    primarySlot.hold = true;
    const heldRead = clients[0]!.request("read", ["repo.tasks.list", {}]);
    await turn();
    assert.equal(primarySlot.held.length, 1);
    const overflowRead = await clients[0]!.request("read", ["repo.tasks.list", {}]);
    assert.equal(overflowRead, "slo-s1-repo-00");
    primarySlot.release();
    await heldRead;

    const slotsHoldingRepo0Before = workers.filter((w) => [...w.lru.values()].includes("slo-s1-repo-00")).length;
    assert.equal(slotsHoldingRepo0Before, 2, "concurrent overflow places repo-00 on 2 slots");
    await clients[0]!.close();
    const slotsHoldingRepo0After = workers.filter((w) => [...w.lru.values()].includes("slo-s1-repo-00")).length;
    assert.equal(slotsHoldingRepo0After, 0, "closeReader(readerId) must release handles on all touched slots");
    assert.equal(
      workers.reduce((sum, w) => sum + w.lru.size, 0),
      repoCount - 1,
      "closing repo-00 must preserve the other 25 resident readers",
    );

    // Also verify real single-worker executeRepoReadRequest LRU eviction on 9th repo (> sqliteMaxPerWorker=8).
    await closeAllRepoReadRuntimes();
    const workerCreated: string[] = [];
    const workerClosed: string[] = [];
    const createRuntime = (input: { readonly repoId: string }) => {
      workerCreated.push(input.repoId);
      return {
        read: (method: string) => ({ repoId: input.repoId, method }),
        close: async () => {
          workerClosed.push(input.repoId);
        },
      } as never;
    };
    const makeReq = (repoId: string, method = "read"): RepoWriterRequestV1 => ({
      schema: "harness-repo-writer-request/v1",
      protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
      requestId: `req-${repoId}-${method}`,
      method: "read",
      payload: {
        readerId: `reader-${repoId}`,
        config: { repoId, rootDir: `/synthetic/${repoId}` },
        method,
        args: method === "read" ? ["repo.tasks.list", {}] : [],
      } as RepoReadPayload,
    });
    for (let i = 0; i < SQLITE_READ_RUNTIME_CACHE_CAPACITY; i += 1) {
      await executeRepoReadRequest(makeReq(`w-repo-${i}`), createRuntime);
    }
    assert.equal(workerCreated.length, 8);
    assert.deepEqual(workerClosed, []);
    await executeRepoReadRequest(makeReq("w-repo-8"), createRuntime);
    assert.deepEqual(workerClosed, ["w-repo-0"], "9th repo must deterministically evict LRU entry and close it");
    await executeRepoReadRequest(makeReq("w-repo-3", "closeReader"), createRuntime);
    assert.deepEqual(workerClosed, ["w-repo-0", "w-repo-3"], "targeted closeReader closes only requested readerId");
  } finally {
    workers.forEach((w) => w.release());
    await Promise.all(clients.map((c) => c.close()));
    workers.forEach((w) => w.emit("exit", 0));
    await closeAllRepoReadRuntimes();
  }
});

// ---------------------------------------------------------------------------
// Invariant 2 (S2): Non-Blocking System, Probe Cache, and Async Decision Git
// ---------------------------------------------------------------------------
test("SLO Invariant 2 (S2): system.read skips RBAC stall, runtimeInstance.show avoids CLI rescan, decisions.list runs 0 worker Git calls", async () => {
  // 2a. daemon.gui.system.read never invokes sessionPrincipal and does not wait on managedRbac.resume.
  const sessionPrincipalMethods: string[] = [];
  const rpcServer = createJsonRpcProtocolServer({
    protocolVersion: currentDaemonProtocolVersion,
    authContext: { transportKind: "unix-socket" },
    sessionPrincipal: async (method) => {
      sessionPrincipalMethods.push(method);
      return undefined;
    },
    host: {
      system: () => ({
        schema: "gui-system-status/v1",
        ok: true,
        observedAt: "2026-12-11T00:00:00.000Z",
        daemon: { daemonId: "slo-s2", pid: process.pid, startedAt: "2026-12-11T00:00:00.000Z" },
        repos: [],
        invalidRepos: [],
        latestControl: null,
        nodeAutoClaim: { enabled: false, configuration: null, maxConcurrent: 1, allowedAgentIds: [], recent: [] },
      }),
      read: async () => ({ ok: true, tasks: [], warnings: [] }),
    } as unknown as DaemonHost,
  });
  await rpcServer.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion },
  });
  await rpcServer.handle({ jsonrpc: "2.0", id: 2, method: "daemon.gui.system.read", params: {} });
  assert.deepEqual(sessionPrincipalMethods, [], "daemon.gui.system.read must never consult sessionPrincipal");

  const parent = mkdtempSync(path.join(tmpdir(), "ha-slo-s2-"));
  const userRoot = path.join(parent, "user");
  const repoRoot = path.join(parent, "repo");
  rosterRepo(repoRoot, "slo-s2-alpha");
  registerDaemonRepo({ canonicalRoot: repoRoot, repoId: "slo-s2-alpha", userRoot, createConvenienceLinks: false });

  const resumeGate = Promise.withResolvers<void>();
  let cliDiscoveries = 0;
  const witness: RuntimeInstallationWitness = {
    installationId: "codex_slo_s2_cached",
    kindId: "codex",
    executablePath: "/opt/synthetic/codex",
    executableEntryPath: "/opt/synthetic/codex",
    version: "codex 1.2.3",
    observedAt: "2026-12-11T00:00:00.000Z",
  };
  const host = await openDaemonHost({
    daemonId: "slo-s2-host",
    userRoot,
    runtimeDiscover: () => {
      cliDiscoveries += 1;
      return [witness];
    },
    managedRbac: {
      run: async () => ({ ok: true }),
      resume: () => resumeGate.promise,
      stop: async () => ({ ok: true }),
    },
  });
  try {
    await host.attachmentsSettled();

    // System read resolves immediately while RBAC resume is still blocked; repo-scoped reads wait.
    assert.equal(await host.sessionPrincipal(auth, "daemon.gui.system.read", {}), undefined);
    let repoResolved = false;
    const gatedRepoCall = host
      .sessionPrincipal(auth, "repo.tasks.list", { repo: { repoId: "slo-s2-alpha" }, payload: {} })
      .then(() => {
        repoResolved = true;
      });
    for (let i = 0; i < 6; i += 1) await turn();
    assert.equal(repoResolved, false, "repo-scoped reads remain gated on RBAC resume");
    resumeGate.resolve();
    await gatedRepoCall;
    assert.equal(repoResolved, true);

    // 2b. daemon.runtimeInstance.show does not trigger 21-CLI rescan on non-probe or warm cached --probe reads.
    const created = (await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "codex-slo",
        name: "Codex SLO",
        kindId: "codex",
        installationId: witness.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "subscription",
      },
      auth,
    )) as Record<string, unknown>;
    assert.equal(created.ok, true);
    cliDiscoveries = 0;

    const nonProbe = (await host.runtimeInstance(
      "daemon.runtimeInstance.show",
      { instanceId: "codex-slo" },
      auth,
    )) as Record<string, unknown>;
    assert.equal(nonProbe.ok, true);
    assert.equal(cliDiscoveries, 0, "non-probe runtimeInstance.show must perform 0 CLI rescans");

    const warmProbe = (await host.runtimeInstance(
      "daemon.runtimeInstance.show",
      { instanceId: "codex-slo", probe: true },
      auth,
    )) as Record<string, unknown>;
    assert.equal(warmProbe.ok, true);
    assert.equal(cliDiscoveries, 0, "warm cached runtimeInstance.show --probe must perform 0 CLI rescans");
  } finally {
    resumeGate.resolve();
    await host.close();
    removeTempRepository(parent);
  }

  // 2c. repo.decisions.list performs 0 synchronous Git calls inside repo-read-worker & uses host async LRU cache.
  const repoCellApiSource = readFileSync(new URL("../src/daemon-host/repo-cell-api.ts", import.meta.url), "utf8");
  assert.equal(repoCellApiSource.includes("makeGitReadinessSource"), false);
  assert.equal(repoCellApiSource.includes("execFileSync"), false);

  const decisionRow = {
    decisionId: "dec_slo_s2",
    proposedAt: "2026-01-01T00:00:00.000Z",
    appliesTo: { modules: ["src/a.ts"], productLines: [] },
    title: "SLO Decision",
    state: "in_effect",
    riskTier: "low",
    urgency: "low",
    body: null,
    reviews: [],
  } as unknown as DecisionProjectionRow;

  const cellApi = createRepoCellApi({
    extracted: {},
    mode: "local",
    fleetRoster: null,
    input: { repoId: "slo-s2-zero-git" },
    state: "attached",
    rootDir: "/nonexistent/path/must/not/invoke/git",
    settings: { readRepository: () => ({ decisionReviewRequirement: "all" }) },
    cellCodedError: hostCodedError,
    dispatchRead,
    projection: {
      listDecisions: (_filters: DecisionListFilters) => ({ decisions: [decisionRow], sourceRevision: 1 }),
      readCut: () => ({ sourceRevision: 1 }),
      readRuntimeDispatchesByDecisions: () => [],
    },
  } as unknown as RepoCellApiContext);
  const workerRaw = cellApi[repoCellSynchronousRead]("repo.decisions.list", { projection: "full" });
  assert.equal(workerRaw.ok, true);
  assert.equal(
    (workerRaw.decisions[0] as { readonly readiness?: unknown }).readiness,
    undefined,
    "repo-read-worker must leave Git readiness to async host enrichment",
  );

  let headSha = "1111111111111111111111111111111111111111";
  const gitCalls: string[] = [];
  const runGit: AsyncDecisionReadinessGitRunner = async (_rootDir, args) => {
    gitCalls.push(args[0] ?? "");
    if (args[0] === "rev-parse") return { ok: true, stdout: headSha };
    if (args[0] === "ls-tree") return { ok: true, stdout: "src/a.ts\n" };
    if (args[0] === "log" || args[0] === "grep") return { ok: true, stdout: "" };
    return { ok: false, stdout: "" };
  };
  const readinessCache = createDecisionReadinessCache(4);
  const baseResult: DaemonDecisionListResult = {
    ok: true,
    projection: "full",
    decisions: [
      { ...decisionRow, currentReviewContentDigest: null, acceptReviewReadiness: null, reviewDispatches: [] },
    ],
    warnings: [],
  };
  const cold = await completeDecisionListReadiness("repo-a", "/unused", baseResult, undefined, runGit, readinessCache);
  assert.equal(gitCalls.length, 4);
  gitCalls.length = 0;
  const warm = await completeDecisionListReadiness("repo-a", "/unused", baseResult, undefined, runGit, readinessCache);
  assert.deepEqual(gitCalls, ["rev-parse"], "warm async readiness hit must only check HEAD rev-parse");
  assert.equal(warm.decisions[0]!.readiness, cold.decisions[0]!.readiness);
  headSha = "2222222222222222222222222222222222222222";
  gitCalls.length = 0;
  const refreshed = await completeDecisionListReadiness(
    "repo-a",
    "/unused",
    baseResult,
    undefined,
    runGit,
    readinessCache,
  );
  assert.equal(gitCalls.length, 4, "HEAD change must invalidate async readiness LRU cache");
  assert.equal(refreshed.decisions[0]!.readiness?.basisCommitSha, headSha);
});

// ---------------------------------------------------------------------------
// Invariant 3 (S3): Indexed Task Reads, Single-Pass Git, Skip validateTaskV2
// ---------------------------------------------------------------------------
test("SLO Invariant 3 (S3): repo.tasks.list dispatches read-worker once, skips persisted validateTaskV2, and uses v42 SQLite indexes", async (t) => {
  // 3a. Single-pass read-worker dispatch across all 11 Git delivery shapes (zero MissingGitFactsError retries).
  const { root, projection: baseProjection, snapshots } = deliveryRepository(t, 4);
  const uniqueSnapshots: TaskLifecycleSnapshot[] = snapshots.map((snapshot, index) => {
    const taskId = `task-slo-s3-${String(index).padStart(2, "0")}`;
    return {
      ...snapshot,
      decisionRelations: [],
      task: snapshot.task ? { ...snapshot.task, taskId, title: `SLO S3 Task ${index}` } : null,
      executions: snapshot.executions.map((execution, execIndex) => ({
        ...execution,
        taskId,
        executionId: `exec-slo-${index}-${execIndex}`,
      })),
    };
  });
  const byTaskId = new Map(uniqueSnapshots.map((s) => [s.task!.taskId, s] as const));
  const emptyRelations = (): TaskRelationProjectionRead => ({
    status: "ready",
    watermark: 1,
    sourceRevision: 1,
    rows: [],
    page: null,
  });
  const listProjection = {
    getEntity: baseProjection.getEntity,
    readPresetSnapshot: baseProjection.readPresetSnapshot,
    read: (taskId: string) => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      packagePath: `tasks/${taskId}`,
      snapshot: byTaskId.get(taskId)!,
    }),
    readTaskIndex: () => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      rows: uniqueSnapshots.map((s) => ({
        taskId: s.task!.taskId,
        supersededBy: null,
        title: s.task!.title,
        status: s.task!.status,
        pinned: s.task!.pinned,
        parentTaskId: s.task!.metadata?.parentTaskId ?? null,
        workKind: s.task!.metadata?.workKind ?? null,
        riskTier: s.task!.metadata?.riskTier ?? null,
        urgency: s.task!.metadata?.urgency ?? null,
        taskClass: s.task!.taskClass,
        packageDisposition: s.task!.packageDisposition ?? "active",
        packagePath: `tasks/${s.task!.taskId}`,
        updatedAt: "2026-12-03T00:00:00.000Z",
      })),
      page: null,
      warnings: [],
    }),
    list: () => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      rows: uniqueSnapshots.map((s) => ({
        taskId: s.task!.taskId,
        packagePath: `tasks/${s.task!.taskId}`,
        generation: "v1" as const,
        workspaceRevision: 1,
        createdAt: "2026-12-01T00:00:00.000Z",
        completedAt: null,
        updatedAt: "2026-12-03T00:00:00.000Z",
        snapshot: s,
      })),
      page: null,
      warnings: [],
    }),
    readTaskDependencyClosure: emptyRelations,
    readTaskRelationsByTargets: emptyRelations,
    readTaskRelationsBySources: emptyRelations,
    readTaskStatuses: (taskIds?: readonly string[]) => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      rows: (taskIds ?? [...byTaskId.keys()]).map((taskId) => ({
        taskId,
        status: byTaskId.get(taskId)?.task?.status ?? null,
      })),
    }),
    readDecisions: () => ({ status: "ready" as const, watermark: 1, sourceRevision: 1, decisions: [] }),
    listPinnedEntities: () => [],
  } as unknown as TaskProjection;

  const expected = makeTaskQueryReadModel({
    rootDir: root,
    projection: listProjection,
    readPinnedEntities: listProjection.listPinnedEntities,
    judgments: repoCellTaskQueryJudgmentsFor(listProjection),
  }).guiTasks({});

  let worker!: InProcessReadWorker;
  const client = openRepoReadClient(
    { repoId: "slo-s3-delivery" as never, rootDir: root as never, ownerId: "test" },
    () => {
      worker = new InProcessReadWorker(
        () =>
          ({
            read: () =>
              makeTaskQueryReadModel({
                rootDir: root,
                projection: listProjection,
                readPinnedEntities: listProjection.listPinnedEntities,
                judgments: repoCellTaskQueryJudgmentsFor(listProjection),
              }).guiTasks({}),
            close: async () => {},
          }) as never,
      );
      queueMicrotask(() =>
        worker.emit("message", {
          schema: "harness-repo-writer-status/v1",
          protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
          kind: "attach-progress",
          progress: { phase: "ready", applied: null, total: null, watermark: null },
        }),
      );
      return worker as unknown as Worker;
    },
  );
  try {
    const actual = await client.request<DaemonTaskSnapshotListResult>("read", ["repo.tasks.list", {}]);
    assert.equal(worker.readDispatches, 1, "repo.tasks.list must execute 1 read-worker dispatch (0 retry rounds)");
    assert.equal(actual.rows.length, expected.rows.length);
    assert.equal(actual.rows.length, 11);
  } finally {
    await client.close();
    worker?.emit("exit", 0);
    await closeAllRepoReadRuntimes();
  }

  // 3b & 3c. Real SQLite projection: skip per-row validateTaskV2 on valid schema, reject schema !== "task/v2",
  // and verify EXPLAIN QUERY PLAN uses v42 scalar/expression indexes.
  assert.ok(taskProjectionSchemaVersion >= 42, `expected schema version >= 42, got ${taskProjectionSchemaVersion}`);
  const tempRoot = mkdtempSync(path.join(tmpdir(), "ha-slo-s3-sqlite-"));
  rosterRepo(tempRoot, "slo-s3-sqlite");
  const eventStore = makeTaskEventStore({ rootDir: tempRoot, repoId: "slo-s3-sqlite" });
  const projectionPath = defaultLifecycleTaskProjectionPath(tempRoot);
  const projection = makeTaskProjection({ rootDir: tempRoot, projectionPath, eventStore });
  projection.rebuild();
  const db = new DatabaseSync(projectionPath);
  try {
    const unvalidatedTask = {
      schema: "task/v2",
      taskId: "task_slo_s3_skip_val",
      title: "Persisted Row",
      taskClass: "standard",
      status: "active",
      graph: REPLAY_TASK_GRAPH,
      currentNode: "implementation",
      iteration: 0,
      pinned: false,
      createdBy: { principal: { personId: "person-slo" }, executor: null },
      completionGateIds: [],
      presetSnapshotDigest: null,
      packageDisposition: "active",
      metadata: { workKind: "bug", riskTier: "high", urgency: "high" },
      syntheticExtraFieldRejectedByStrictValidator: true,
    } as unknown as TaskV2;
    assert.ok(validateTaskV2(unvalidatedTask, true).length > 0, "fixture must fail strict validateTaskV2");

    db.prepare(
      "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, 1, ?, 'active', '2026-12-11T00:00:00.000Z')",
    ).run(
      "task_slo_s3_skip_val",
      JSON.stringify({
        revision: 1,
        task: unvalidatedTask,
        executions: [],
        reviews: [],
        consents: [],
        gateWitnesses: [],
        edgesTaken: [],
        lease: null,
      }),
    );

    // Persisted schema === "task/v2" rows skip recursive validateTaskV2 on read.
    const readRow = projection.read("task_slo_s3_skip_val");
    assert.equal(readRow.snapshot?.task?.taskId, "task_slo_s3_skip_val");
    const indexRead = projection.readTaskIndex({ workKind: "bug", riskTier: "high", urgency: "high" });
    assert.deepEqual(
      indexRead.rows.map((r) => r.taskId),
      ["task_slo_s3_skip_val"],
    );

    // Corrupted schema !== "task/v2" must still be rejected fail-closed.
    db.prepare("UPDATE task_snapshot SET snapshot_json = ? WHERE task_id = ?").run(
      JSON.stringify({ revision: 1, task: { ...unvalidatedTask, schema: "task/corrupt" } }),
      "task_slo_s3_skip_val",
    );
    assert.throws(() => projection.read("task_slo_s3_skip_val"), /projection snapshot mismatch/u);
    assert.throws(() => projection.readTaskIndex({}), /projection snapshot mismatch/u);

    // EXPLAIN QUERY PLAN verifies v42 indexes on work_kind, risk_tier, urgency, and execution ordering.
    const explain = (sql: string, ...params: (string | number)[]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as readonly { readonly detail: string }[]).map(
        ({ detail }) => detail,
      );
    for (const [jsonPath, indexName, value] of [
      ["$.task.metadata.workKind", "task_snapshot_work_kind", "bug"],
      ["$.task.metadata.riskTier", "task_snapshot_risk_tier", "high"],
      ["$.task.metadata.urgency", "task_snapshot_urgency", "high"],
    ] as const) {
      const plan = explain(
        `SELECT task_snapshot.task_id FROM task_snapshot WHERE json_extract(task_snapshot.snapshot_json, '${jsonPath}') = ? ORDER BY task_snapshot.task_id LIMIT ?`,
        value,
        25,
      );
      const indexPattern = new RegExp(`USING (?:COVERING )?INDEX ${indexName}\\b`, "u");
      assert.ok(
        plan.some((line) => indexPattern.test(line)),
        `expected ${indexName}, got: ${plan.join(" | ")}`,
      );
      assert.ok(
        !plan.some((line) => line.includes("SCAN task_snapshot") || line.includes("USE TEMP B-TREE")),
        `unexpected scan/temp-sort for ${indexName}: ${plan.join(" | ")}`,
      );
    }
    const execPlan = explain(
      "SELECT task_id, value_json FROM entity_projection WHERE entity_kind = 'execution' " +
        "AND task_id IN (SELECT value FROM json_each(?)) " +
        "ORDER BY task_id, json_extract(value_json, '$.iteration'), json_extract(value_json, '$.claimedAt'), entity_id",
      JSON.stringify(["t1", "t2"]),
    );
    assert.ok(
      execPlan.some((line) => /USING (?:COVERING )?INDEX entity_projection_execution_order\b/u.test(line)),
      `expected entity_projection_execution_order, got: ${execPlan.join(" | ")}`,
    );
  } finally {
    db.close();
    projection.close();
    await eventStore.drain();
    removeTempRepository(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Invariant 4 (S4): Pre-Serialized Watermark Cache & WeakMap Frame Reuse
// ---------------------------------------------------------------------------
test("SLO Invariant 4 (S4): watermark cache serves whitelisted reads with 0 SQLite dispatches, WeakMap JSON reuse, and auth-before-cache isolation", async () => {
  for (const method of [
    "repo.entity.kinds.read",
    "repo.vertical.declaration.read",
    "repo.workspace.summary.read",
  ] as const) {
    assert.equal(isWatermarkCachedReadMethod(method), true);
  }

  let watermark = 10;
  let sqliteDispatches = 0;
  let authChecks = 0;
  const cache = createRepoWatermarkReadCache();
  const catalog: EntityKindCatalogV1 = buildEntityKindCatalog([], 1);
  const verticalDeclarationRead = buildVerticalDeclarationRead({
    schema: "repository-vertical-declaration/v1",
    revision: 1,
    definition: decodeVerticalDefinition(JSON.parse(readFileSync(`${defaultAssets}/vertical.json`, "utf8"))),
  });

  const cell = {
    status: () => makeAttachedStatus("slo-s4", { projectionWatermark: watermark, ledgerRevision: watermark }),
    read: async (method: string) => {
      sqliteDispatches += 1;
      if (method === "repo.entity.kinds.read") return catalog;
      if (method === "repo.vertical.declaration.read") return verticalDeclarationRead;
      return {
        schema: "daemon.workspace-summary/v1",
        ok: true,
        status: "ready",
        ...summarizeWorkspace([], []),
        watermark,
        sourceRevision: watermark,
        warnings: [],
      };
    },
  } as unknown as RepoCell;

  const repoApi = createDaemonHostRepositoryApi({
    input: { userRoot: "/tmp/slo-s4-unused", daemonId: "slo-s4" },
    cells: new Map([["slo-s4", cell]]),
    warming: new Map(),
    unavailable: new Map(),
    watermarkReadCache: cache,
    closeSignal: new AbortController().signal,
    requireHostMode: () => undefined,
    admitHostMode: () => ({ ok: true }),
    attemptHostRecovery: async () => undefined,
    hostCodedError,
    binding: async (_rootDir: string, authCtx: DaemonAuthenticationContext) => {
      const personId = authCtx.oidcPrincipal?.personId ?? "owner";
      return {
        actor: { principal: { personId }, executor: null },
        source: "local",
        identityAuthorization: {
          session: {
            provider: {
              policyRef: "slo-auth@1",
              authority: "slo-auth",
              deniedReasonCode: "policy_denied",
              authorize: async () => {
                authChecks += 1;
                const allowed = personId !== "mallory";
                return {
                  outcome: allowed ? ("allowed" as const) : ("denied" as const),
                  reasonCode: allowed ? "allowed" : "policy_denied",
                };
              },
            },
            personId,
            accessToken: `tok:${personId}`,
            url: "http://127.0.0.1:8080",
            realm: "harness",
            clientId: "harness-center",
          },
        },
      };
    },
    now: () => "2026-12-11T00:00:00.000Z",
    point: () => ({ daemonId: "slo-s4", pid: process.pid, startedAt: "2026-12-11T00:00:00.000Z" }),
    fleetVersionWarnings: new Map(),
    fleetCenter: null,
    scheduleScheduler: { refresh: async () => undefined },
  } as unknown as DaemonHostApiContext);

  const alice = makePrincipalAuth("alice");
  const bob = makePrincipalAuth("bob");
  const mallory = makePrincipalAuth("mallory");

  // 1. All 3 whitelisted reads: 1 cold dispatch each, then 0 dispatches on warm repeats + WeakMap JSON attached.
  for (const method of [
    "repo.entity.kinds.read",
    "repo.vertical.declaration.read",
    "repo.workspace.summary.read",
  ] as const) {
    const dispatchesBefore = sqliteDispatches;
    const coldResult = await repoApi.read("slo-s4", method, {}, alice);
    assert.equal(sqliteDispatches, dispatchesBefore + 1, `${method} cold miss runs 1 SQLite dispatch`);
    const warmResult = await repoApi.read("slo-s4", method, {}, alice);
    assert.equal(sqliteDispatches, dispatchesBefore + 1, `${method} warm hit must run 0 SQLite dispatches`);
    const preSerialized = preSerializedResultJsonOf(warmResult);
    assert.equal(typeof preSerialized, "string", `${method} must attach WeakMap pre-serialized JSON`);
    const frame = encodeJsonRpcFrame({ jsonrpc: "2.0", id: 7, result: warmResult });
    assert.equal(frame, `{"jsonrpc":"2.0","id":7,"result":${preSerialized}}\n`);
    assert.equal(coldResult, warmResult);
  }
  assert.equal(cache.stats().hits, 3);
  assert.equal(cache.stats().misses, 3);

  // 2. Auth-before-cache: denied principal fails BEFORE cache lookup with 0 SQLite dispatches.
  const dispatchesBeforeDenied = sqliteDispatches;
  const authBeforeDenied = authChecks;
  await assert.rejects(repoApi.read("slo-s4", "repo.workspace.summary.read", {}, mallory), {
    code: "authorization_denied",
  });
  assert.equal(authChecks, authBeforeDenied + 1);
  assert.equal(sqliteDispatches, dispatchesBeforeDenied, "denied caller must perform 0 SQLite dispatches");

  // 3. Principal isolation: Bob misses Alice's cache entry, then hits his own on repeat.
  const dispatchesBeforeBob = sqliteDispatches;
  await repoApi.read("slo-s4", "repo.workspace.summary.read", {}, bob);
  assert.equal(sqliteDispatches, dispatchesBeforeBob + 1, "different principal must not share cache key");
  await repoApi.read("slo-s4", "repo.workspace.summary.read", {}, bob);
  assert.equal(sqliteDispatches, dispatchesBeforeBob + 1, "second Bob read hits Bob's isolated entry");

  // 4. Watermark advance invalidates stale cache entries cleanly.
  watermark = 11;
  const dispatchesBeforeAdvance = sqliteDispatches;
  await repoApi.read("slo-s4", "repo.workspace.summary.read", {}, alice);
  assert.equal(sqliteDispatches, dispatchesBeforeAdvance + 1, "watermark advance must trigger fresh load");
});

// ---------------------------------------------------------------------------
// Invariant 5 (S5): Home Single-RPC, Warm Hit Overlay, Concurrency 6, Coalescing
// ---------------------------------------------------------------------------
test("SLO Invariant 5 (S5): home.read runs 1 dispatch/repo cold, 0 warm with live overlay, max concurrency 6, and schedule coalescing", async () => {
  assert.equal(storageReadPolicy.defaultValue.homeOverview.maxConcurrency, 6);
  const tempUserRoot = mkdtempSync(path.join(tmpdir(), "ha-slo-s5-home-"));
  const repoIds = Array.from({ length: 14 }, (_, i) => `slo-home-${String(i).padStart(2, "0")}`);
  const registry = {
    schema: "harness-daemon-registry/v2",
    connections: [{ id: "local", kind: "local", displayName: "This device", state: "enabled" }],
    repos: repoIds.map((repoId) => ({
      repoId,
      canonicalRoot: `/synthetic/${repoId}`,
      authoredBranch: "main",
      displayName: repoId,
      connectionId: "local",
      state: "enabled",
      mode: "local",
      registeredAt: "2026-12-11T00:00:00.000Z",
    })),
  };
  mkdirSync(tempUserRoot, { recursive: true });
  writeFileSync(path.join(tempUserRoot, "registry.json"), JSON.stringify(registry));

  const cache = createRepoWatermarkReadCache();
  let homeSummaryDispatches = 0;
  let legacyReadCalls = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let liveAlive = true;
  let nowIso = "2026-12-11T12:00:00.000Z";

  const cells = new Map<string, RepoCell>();
  for (const repoId of repoIds) {
    const isTrackedLive = repoId === "slo-home-00";
    const cell: Partial<RepoCell> = {
      status: () => makeAttachedStatus(repoId, { projectionWatermark: 20, ledgerRevision: 20 }),
      read: async () => {
        legacyReadCalls += 1;
        throw new Error("home.read must not fall back to multi-RPC cell.read");
      },
      liveRuntimeActivity: (sid) =>
        isTrackedLive && sid === "sess-live-0" ? { processAlive: liveAlive, outputAtMs: Date.parse(nowIso) } : null,
      liveRuntimeSessions: () =>
        isTrackedLive
          ? [{ runtimeSessionId: "sess-live-0", processAlive: liveAlive, outputAtMs: Date.parse(nowIso) }]
          : [],
      readHomeSummary: async (query): Promise<RepoHomeSummary> => {
        homeSummaryDispatches += 1;
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await turn();
        inFlight -= 1;
        return {
          watermark: 20,
          status: "ready",
          windowStartMs: Date.parse(query.since24hIso),
          agenda: {
            awaitingYou: [],
            awaitingRework: [],
            awaitingAdjudication: [],
            underReview: [],
            surfaceOverlaps: [],
            surfaceOverlapsTruncated: false,
            awaitingReplyMore: false,
          },
          workspace: {
            active: 3,
            submitted: 0,
            inReview: 0,
            blocked: 0,
            lastChangedAt: "2026-12-11T11:55:00.000Z",
            decisionsInboxCount: 0,
          },
          deliveredTasks: [],
          runtimeGroups: isTrackedLive
            ? [
                {
                  key: "task-live",
                  label: "Live Task",
                  taskId: "task_live",
                  runningCount: 1,
                  runningSessionIds: ["sess-live-0"],
                  latestStatus: "running",
                  latestActivityAt: "2026-12-11T11:55:00.000Z",
                  latestAgentName: "Worker",
                },
              ]
            : [],
          runningSessionIds: isTrackedLive ? ["sess-live-0"] : [],
        };
      },
    };
    cells.set(repoId, cell as RepoCell);
  }

  const context: HomeOverviewContext = {
    input: { userRoot: tempUserRoot },
    cells,
    warming: new Map(),
    unavailable: new Map(),
    watermarkReadCache: cache,
    now: () => nowIso,
  };
  const caller = makePrincipalAuth("alice");

  try {
    // Cold pass: exactly 1 readHomeSummary per repo, 0 legacy cell.read calls, peak concurrency = 6.
    const cold = await readHomeOverview({ context, auth: caller, timeoutMs: 5_000 });
    assert.equal(cold.ok, true);
    assert.equal(homeSummaryDispatches, repoIds.length, "cold home.read must run exactly 1 readHomeSummary per repo");
    assert.equal(legacyReadCalls, 0);
    assert.equal(peakInFlight, 6, "home.read must bound concurrency to 6");
    assert.equal(cold.repos[0]!.liveAgents, 1);

    // Warm pass: 0 SQLite dispatches while live runtime overlay updates liveAgents from 1 -> 0 immediately.
    nowIso = "2026-12-11T12:00:05.000Z";
    liveAlive = false;
    const warm = await readHomeOverview({ context, auth: caller, timeoutMs: 5_000 });
    assert.equal(homeSummaryDispatches, repoIds.length, "warm watermark hit must run 0 SQLite dispatches");
    assert.equal(warm.repos[0]!.liveAgents, 0, "fresh live runtime activity must overlay outside watermark cache");
    assert.equal(warm.repos[0]!.runningCount, 0);
  } finally {
    removeTempRepository(tempUserRoot);
  }

  // 5b. schedule-scheduler coalesces overlapping refresh(repoId) bursts cleanly.
  const actor = { principal: { personId: "slo-s5" }, executor: null } as const;
  const makeSched = (id: string): ScheduleV1 =>
    createScheduleV1({
      scheduleId: id,
      name: id,
      mode: "detect",
      spec: {
        trigger: { kind: "interval", everyMs: 30 * 60_000, anchorAt: "2026-12-11T10:00:00.000Z" },
        target: { kind: "agent", agentId: "worker" },
        mission: `Run ${id}`,
      },
      actor,
      occurredAt: "2026-12-11T10:00:00.000Z",
    });
  const makeSchedRepo = (repoId: string) => {
    let listCalls = 0;
    let gate: Promise<void> | null = null;
    const schedules = [makeSched(`sched-${repoId}`)];
    return {
      repoId,
      get listCalls() {
        return listCalls;
      },
      setGate(next: Promise<void> | null) {
        gate = next;
      },
      cell: {
        scheduleOccurrenceSettlementOwner: async () => "runtime-attempt",
        hasBuiltinExecutor: async () => true,
        status: () => makeAttachedStatus(repoId),
        run: async (action: { readonly kind: string }) => {
          if (gate) await gate;
          if (action.kind === "schedule-list") {
            listCalls += 1;
            return {
              outcome: "applied",
              opId: `read:${repoId}:${listCalls}`,
              revision: listCalls,
              evidence: "ok",
              schedules: schedules.map((s) => ({ ...s, definitionRevision: 1, nextRunAt: "2026-12-11T10:30:00.000Z" })),
            };
          }
          return { outcome: "applied" };
        },
        read: async () => ({ ok: true, status: "ready", session: null, result: null, settlement: null }),
      } as unknown as RepoCell,
    };
  };
  const rA = makeSchedRepo("sched-a");
  const rB = makeSchedRepo("sched-b");
  const rC = makeSchedRepo("sched-c");
  const scheduler = makeScheduleScheduler({
    cells: new Map([
      [rA.repoId, rA.cell],
      [rB.repoId, rB.cell],
      [rC.repoId, rC.cell],
    ]),
    localBinding: () => ({ actor, source: "local" as const }),
    now: () => "2026-12-11T10:00:00.000Z",
    setTimer: () => ({ unref: () => {} }) as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => {},
  });
  try {
    await scheduler.start();
    assert.equal(rA.listCalls, 1);
    assert.equal(rB.listCalls, 1);
    assert.equal(rC.listCalls, 1);

    await Promise.all([
      scheduler.refresh("sched-a"),
      scheduler.refresh("sched-b"),
      scheduler.refresh("sched-a"),
      scheduler.refresh("sched-b"),
    ]);
    assert.equal(rA.listCalls, 2);
    assert.equal(rB.listCalls, 2);
    assert.equal(rC.listCalls, 1, "clean repo must not be re-read on targeted refresh burst");

    let release!: () => void;
    rA.setGate(new Promise<void>((resolve) => (release = resolve)));
    const inflight = scheduler.refresh("sched-a");
    await turn();
    const burst = Promise.all([
      scheduler.refresh("sched-a"),
      scheduler.refresh("sched-b"),
      scheduler.refresh("sched-a"),
    ]);
    rA.setGate(null);
    release();
    await Promise.all([inflight, burst]);
    assert.equal(rA.listCalls, 4, "in-flight + 1 coalesced follow-up pass");
    assert.equal(rB.listCalls, 3, "1 coalesced follow-up pass");
    assert.equal(rC.listCalls, 1);
  } finally {
    await scheduler.close();
  }
});

// ---------------------------------------------------------------------------
// Invariant 6 (PR #5115): Token Usage 30d Settled Dispatches Open 0 .jsonl Files
// ---------------------------------------------------------------------------
test("SLO Invariant 6 (PR #5115): repo.agentRuntime.tokenUsage 30d settled dispatches perform 0 .jsonl stream opens", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-slo-token-30d-"));
  const originalOpenSync = fs.openSync;
  const exists = fs.existsSync;
  const nowIso = "2026-12-11T12:00:00.000Z";
  const settledCount = 125;
  const settledRows: ReturnType<TaskProjection["readRuntimeDispatchPage"]>["rows"][number][] = [];
  const lifecycleEntries: Parameters<typeof lifecycleReadForSync>[0] = [];

  for (let i = 0; i < settledCount; i += 1) {
    const dispatchId = `dispatch_${(i + 1).toString(16).padStart(24, "0")}`;
    // Spread across the last 29 days inside the 30d window.
    const startedAt = new Date(Date.parse(nowIso) - (i % 29) * 24 * 60 * 60 * 1000 - 60_000).toISOString();
    const endedAt = new Date(Date.parse(startedAt) + 30_000).toISOString();
    settledRows.push({
      event: {
        schema: "agent-runtime-event/v1",
        eventId: dispatchId,
        workspaceRevision: i + 1,
        opId: dispatchId,
        actor: { principal: { personId: "person-slo" }, executor: null },
        source: "local",
        occurredAt: startedAt,
        type: "runtime_dispatch_requested",
        payload: {
          dispatchId,
          runtimeSessionId: `runtime-settled-30d-${i}`,
          instanceId: "instance-codex",
          installationId: "install-slo",
          kindId: "codex",
          dispatchKey: dispatchId,
          definitionSnapshotRef: "artifact:runtime-definition/slo",
          startedAt,
          taskId: `task-slo-${i % 5}`,
          executionId: `exec-slo-${i}`,
          agentId: "terra",
          agentName: "Terra",
          squadId: i % 2 === 0 ? "squad-alpha" : "squad-beta",
          definitionSnapshot: {
            schema: "agent-definition-snapshot/v1",
            configVersion: 1,
            instanceId: "instance-codex",
            installationId: "install-slo",
            kindId: "codex",
            providerId: "openai",
            model: "gpt-test",
            reasoningEffort: null,
            endpointKind: "official",
            baseUrlHash: null,
            authMode: "subscription",
          },
        },
      },
      metrics: {
        inputTokens: 100,
        cacheReadTokens: 20,
        cacheWriteTokens: 0,
        outputTokens: 30,
        totalTokens: 150,
        toolCallCount: 1,
        usageUnavailable: false,
      },
      endedAt,
      outcome: "succeeded",
    });
    lifecycleEntries.push({
      dispatchId,
      runtimeSessionId: `runtime-settled-30d-${i}`,
      attemptSettled: true,
      outcome: "succeeded",
    });
  }

  const makeProjection = (
    rows: readonly ReturnType<TaskProjection["readRuntimeDispatchPage"]>["rows"][number][],
    entries: Parameters<typeof lifecycleReadForSync>[0],
  ) => {
    const baseLifecycle = lifecycleReadForSync(entries);
    return {
      readCut: () => ({ status: "ready" as const, watermark: rows.length, sourceRevision: rows.length }),
      getEntity: (_kind: string, id: string) => ({ value: { name: id } }),
      readRuntimeDispatchPage: () => ({ rows, done: true, nextCursor: null }),
      readDispatchLifecycle: (q: Parameters<typeof baseLifecycle>[0]) => baseLifecycle(q),
      readTaskIndex: (q: { readonly taskIds?: readonly string[] }) => ({
        rows: (q.taskIds ?? []).map((taskId) => ({ taskId, title: taskId, taskClass: "task", parentTaskId: null })),
      }),
    } as unknown as Parameters<typeof agentRuntimeTokenUsageHandler>[0]["projection"];
  };

  try {
    let layoutProbes = 0;
    fs.existsSync = (candidate) => {
      if (String(candidate).endsWith("harness.yaml")) layoutProbes++;
      return exists(candidate);
    };
    const openedPaths: string[] = [];
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      openedPaths.push(String(args[0]));
      return originalOpenSync(...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();

    // Pure settled 30d workload: MUST perform 0 .jsonl stream opens!
    const settledUsage = agentRuntimeTokenUsageHandler({
      rootDir,
      now: () => nowIso,
      projection: makeProjection(settledRows, lifecycleEntries),
      range: "30d",
    });
    assert.deepEqual(validateAgentRuntimeTokenUsage(settledUsage), []);
    assert.equal(settledUsage.totals.totalTokens, settledCount * 150);
    assert.deepEqual(
      openedPaths.filter((p) => p.endsWith(".jsonl")),
      [],
      "settled 30d dispatches must perform 0 .jsonl event-stream file opens",
    );

    assert.equal(layoutProbes, 0, "settled rows must not resolve the stream layout");
    const first = settledRows[0]!;
    const invalid = { ...first, event: { ...first.event, payload: { ...first.event.payload, dispatchId: "../bad" } } };
    assert.throws(
      () =>
        agentRuntimeTokenUsageHandler({
          rootDir,
          now: () => nowIso,
          projection: makeProjection([invalid], lifecycleEntries),
          range: "30d",
        }),
      /dispatch id is invalid/u,
    );

    // Adding 1 live unsettled dispatch opens ONLY that 1 live stream (still 0 opens for the 125 settled rows).
    const liveDispatchId = "dispatch_00000000000000000000f777";
    openDispatchStream(rootDir, {
      dispatchId: liveDispatchId,
      runtimeSessionId: "runtime-live-30d",
      instanceId: "instance-codex",
      startedAt: "2026-12-11T11:55:00.000Z",
      taskId: "task-slo-0",
      executionId: "exec-live",
      agentId: "terra",
      agentName: "Terra",
      squadId: "squad-alpha",
      kindId: "codex",
      model: "gpt-test",
    });
    appendRuntimeWorkerRecord(rootDir, liveDispatchId, {
      kind: "runtime_metrics",
      inputTokens: 400,
      cacheReadTokens: 0,
      outputTokens: 100,
      totalTokens: 500,
      toolCallCount: 2,
      compacted: false,
      raw: { input_tokens: 400, output_tokens: 100 },
    });
    openedPaths.length = 0;

    const mixedRows = [
      ...settledRows,
      {
        event: {
          ...settledRows[0]!.event,
          eventId: liveDispatchId,
          workspaceRevision: settledCount + 1,
          opId: liveDispatchId,
          occurredAt: "2026-12-11T11:55:00.000Z",
          payload: {
            ...settledRows[0]!.event.payload,
            dispatchId: liveDispatchId,
            runtimeSessionId: "runtime-live-30d",
            dispatchKey: liveDispatchId,
            startedAt: "2026-12-11T11:55:00.000Z",
          },
        },
        metrics: null,
        endedAt: null,
        outcome: null,
      },
    ];
    const mixedLifecycle = [
      ...lifecycleEntries,
      {
        dispatchId: liveDispatchId,
        runtimeSessionId: "runtime-live-30d",
        attemptSettled: false,
        process: "alive" as const,
        outcome: null,
      },
    ];
    const mixedUsage = agentRuntimeTokenUsageHandler({
      rootDir,
      now: () => nowIso,
      projection: makeProjection(mixedRows, mixedLifecycle),
      range: "30d",
    });
    assert.deepEqual(validateAgentRuntimeTokenUsage(mixedUsage), []);
    assert.equal(mixedUsage.totals.totalTokens, settledCount * 150 + 500);
    let revision = 5000,
      pages = 0;
    const mutable = mixedRows.at(-1)!;
    const rows = Array.from({ length: 4000 }, (_, i) => {
      const source = settledRows[i % settledCount]!;
      const dispatchId = "dispatch_" + (i + 1).toString(16).padStart(24, "0");
      const startedAt = new Date(Date.parse(nowIso) - (4000 - i) * 600000).toISOString();
      return {
        ...source,
        event: {
          ...source.event,
          payload: {
            ...source.event.payload,
            dispatchId,
            startedAt,
            agentId: "agent-" + (i % 14),
            taskId: "task-" + (i % 40),
            runtimeSessionId: i === 3 ? "runtime-live-30d" : "s-" + i,
            definitionSnapshot: { ...source.event.payload.definitionSnapshot, model: "gpt-5" },
          },
        },
        endedAt: startedAt,
      };
    });
    const active = {
      ...mutable,
      event: {
        ...mutable.event,
        payload: {
          ...mutable.event.payload,
          startedAt: rows[3]!.event.payload.startedAt,
          taskId: "task-3",
          agentId: "agent-3",
          definitionSnapshot: { ...mutable.event.payload.definitionSnapshot, model: "gpt-5" },
        },
      },
    };
    const heavy = [...rows.slice(0, 4), active, ...rows.slice(4)];
    const base = makeProjection(heavy, mixedLifecycle);
    const projection = {
      ...base,
      readCut: () => ({ status: "ready" as const, watermark: revision, sourceRevision: revision }),
      readRuntimeDispatchPage: (q: Parameters<TaskProjection["readRuntimeDispatchPage"]>[0]) => {
        pages++;
        const offset = q.cursor ? heavy.findIndex((r) => r.event.payload.dispatchId === q.cursor?.dispatchId) + 1 : 0;
        const page = heavy.slice(offset, offset + q.limit),
          end = page.at(-1)!.event.payload;
        return {
          rows: page,
          done: offset + page.length === heavy.length,
          nextCursor: { startedAt: end.startedAt!, dispatchId: end.dispatchId },
        };
      },
    };
    let clock = nowIso;
    const readUsage = (repoId = "a", range: "30d" | "7d" = "30d") =>
      agentRuntimeTokenUsageHandler({ rootDir, repoId, projection, range, now: () => clock });
    const reference = () =>
      readAgentRuntimeTokenUsage({
        rootDir,
        projection: { ...projection },
        now: clock,
        range: "30d",
        cut: projection.readCut(),
        entityLabel: (id) => id,
        taskOf: (taskId) => ({ taskId, title: taskId, taskClass: "task", parentTaskId: null }),
      });
    const compare = (value: ReturnType<typeof readUsage>) =>
      assert.equal(JSON.stringify(value), JSON.stringify(reference()));
    compare(readUsage());
    const coldPages = pages;
    clock = new Date(Date.parse(clock) + 1).toISOString();
    appendRuntimeWorkerRecord(rootDir, liveDispatchId, {
      kind: "runtime_metrics",
      inputTokens: 90000,
      cacheReadTokens: 1,
      outputTokens: 120,
      totalTokens: 90120,
      toolCallCount: 3,
      compacted: false,
      raw: {},
    });
    const updated = readUsage();
    assert.equal(pages, coldPages, "active overlay must read zero history pages");
    assert.equal(updated.totals.totalTokens, 4000 * 150 + 90120);
    compare(updated);
    for (const invalidate of [
      () => {
        revision++;
      },
      () => {
        revision--;
      },
      () => {},
      () => {},
    ].entries()) {
      const [i, change] = invalidate;
      change();
      const before = pages;
      readUsage(i >= 2 ? "b" : "a", i === 3 ? "7d" : "30d");
      assert.ok(pages > before, "revision, rollback, repository or window changes must miss");
    }
    const jsonlOpens = openedPaths.filter((p) => p.endsWith(".jsonl"));
    assert.ok(jsonlOpens.length > 0, "the single unsettled live dispatch must read its stream");
    assert.ok(
      jsonlOpens.every((p) => p.includes(liveDispatchId)),
      `only the 1 unsettled dispatch may open a .jsonl stream; got ${JSON.stringify(jsonlOpens)}`,
    );
  } finally {
    fs.openSync = originalOpenSync;
    fs.existsSync = exists;
    syncBuiltinESMExports();
    removeTempRepository(rootDir);
  }
});
