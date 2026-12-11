// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { consumeKnownError } from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { readHomeOverview, type HomeOverviewContext } from "../src/daemon-host/home/home-overview-read.ts";
import type { RepoHomeSummary } from "../src/daemon-host/home/home-overview-types.ts";
import { validateHomeOverviewResult } from "../src/daemon-host/home/home-overview-validation.ts";
import { createRepoWatermarkReadCache } from "../src/daemon-host/watermark-read-cache.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import type { RepoCell, RepoCellBinding, RepoCellStatus } from "../src/daemon-host/repo-cell-types.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function createRepoRow(
  repoId: string,
  options: { displayName?: string; mode?: "local" | "remote-edge"; state?: "enabled" | "disabled" } = {},
) {
  return {
    repoId,
    displayName: options.displayName ?? repoId,
    canonicalRoot: `/tmp/${repoId}`,
    authoredBranch: "main",
    mode: options.mode ?? "local",
    connectionId: "local",
    state: options.state ?? "enabled",
    registeredAt: "2026-09-01T00:00:00.000Z",
  };
}

function createRegistry(repos: readonly ReturnType<typeof createRepoRow>[]) {
  return {
    schema: "harness-daemon-registry/v2",
    connections: [{ id: "local", kind: "local", displayName: "This device", state: "enabled" }],
    repos,
  };
}

function makeAttachedStatus(repoId: string, overrides: Partial<RepoCellStatus> = {}): RepoCellStatus {
  return {
    repoId,
    rootDir: `/tmp/${repoId}`,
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

function makeEmptySummary(overrides: Partial<RepoHomeSummary> = {}): RepoHomeSummary {
  return {
    watermark: 10,
    status: "ready",
    windowStartMs: Date.parse("2026-10-30T00:00:00.000Z"),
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
      active: 0,
      submitted: 0,
      inReview: 0,
      blocked: 0,
      lastChangedAt: null,
      decisionsInboxCount: 0,
    },
    deliveredTasks: [],
    runtimeGroups: [],
    runningSessionIds: [],
    ...overrides,
  };
}

function makeUserAuth(personId: string): DaemonAuthenticationContext {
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

test("home overview: aggregates repos in 1 read-worker dispatch/repo with full activity DTO and quiet/offline states", async () => {
  const tempUserRoot = path.join(tmpdir(), `ha-home-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(tempUserRoot, { recursive: true });

  const nowIso = "2026-11-05T12:00:00.000Z";
  const recentIso = "2026-11-05T11:58:00.000Z";

  const registryData = createRegistry([
    createRepoRow("repo-active", { displayName: "Active Repo" }),
    createRepoRow("repo-adjudication", { displayName: "Adjudication Repo" }),
    createRepoRow("repo-quiet", { displayName: "Quiet Repo" }),
    createRepoRow("repo-offline", { displayName: "Offline Edge Repo", mode: "remote-edge" }),
    createRepoRow("repo-disabled", { displayName: "Disabled Repo", state: "disabled" }),
  ]);
  writeFileSync(path.join(tempUserRoot, "registry.json"), JSON.stringify(registryData, null, 2));

  const cells = new Map<string, RepoCell>();
  const warming = new Map<string, RepoCellStatus>();
  const unavailable = new Map<string, RepoCellStatus>();

  let activeReadDispatches = 0;
  const activeCell: Partial<RepoCell> = {
    status: () => makeAttachedStatus("repo-active"),
    readHomeSummary: async (query) => {
      activeReadDispatches += 1;
      assert.match(query.since24hIso, /^\d{4}-/);
      return makeEmptySummary({
        windowStartMs: Date.parse(query.since24hIso),
        agenda: {
          awaitingYou: [
            {
              relationId: "rel-1",
              sourceRef: "task/task_123",
              title: "待确认设计方案",
              question: "需要你确认主页布局",
            },
          ],
          awaitingRework: [],
          awaitingAdjudication: [{ taskId: "task_owner_adjudication", title: "待业主签发事项" }],
          underReview: [],
          surfaceOverlapsTruncated: true,
          awaitingReplyMore: true,
          surfaceOverlaps: [0, 1, 2].flatMap((index) => [
            {
              taskId: `task_overlap_${index}_left`,
              title: index === 0 ? "左任务" : `左任务 ${index}`,
              targetTaskId: `task_overlap_${index}_right`,
              targetTitle: index === 0 ? "右任务" : `右任务 ${index}`,
              paths: [index === 0 ? "packages/shared.ts" : `packages/shared-${index}.ts`],
              confidence: "high",
            },
            {
              taskId: `task_overlap_${index}_right`,
              title: index === 0 ? "右任务" : `右任务 ${index}`,
              targetTaskId: `task_overlap_${index}_left`,
              targetTitle: index === 0 ? "左任务" : `左任务 ${index}`,
              paths: [index === 0 ? "packages/shared.ts" : `packages/shared-${index}.ts`],
              confidence: "high",
            },
          ]),
        },
        workspace: {
          active: 4,
          submitted: 2,
          inReview: 3,
          blocked: 1,
          lastChangedAt: recentIso,
          decisionsInboxCount: 2,
        },
        deliveredTasks: [{ taskId: "task_789", title: "多窗口历史已合入", updatedAt: recentIso }],
        runtimeGroups: [
          {
            key: "group-1",
            label: "后台索引重建",
            runningCount: 1,
            runningSessionIds: ["sess-1"],
            latestStatus: "running",
            latestActivityAt: recentIso,
            latestAgentName: "Worker-1",
          },
        ],
        runningSessionIds: ["sess-1"],
      });
    },
  };
  cells.set("repo-active", activeCell as RepoCell);

  const adjudicationCell: Partial<RepoCell> = {
    status: () => makeAttachedStatus("repo-adjudication"),
    readHomeSummary: async (query) =>
      makeEmptySummary({
        windowStartMs: Date.parse(query.since24hIso),
        agenda: {
          awaitingYou: [],
          awaitingRework: [],
          awaitingAdjudication: [{ taskId: "task_456", title: "索引优化执行" }],
          underReview: [],
          surfaceOverlaps: [],
          surfaceOverlapsTruncated: false,
          awaitingReplyMore: false,
        },
      }),
  };
  cells.set("repo-adjudication", adjudicationCell as RepoCell);

  const quietCell: Partial<RepoCell> = {
    status: () => makeAttachedStatus("repo-quiet"),
    readHomeSummary: async (query) => makeEmptySummary({ windowStartMs: Date.parse(query.since24hIso) }),
  };
  cells.set("repo-quiet", quietCell as RepoCell);

  unavailable.set("repo-offline", {
    state: "unavailable",
    lastError: "边缘节点未连接 (replica_unavailable)",
  } as RepoCellStatus);

  const mockContext: HomeOverviewContext = {
    input: { userRoot: tempUserRoot },
    cells,
    warming,
    unavailable,
    now: () => nowIso,
  };
  const auth = { transportKind: "unix-socket" } as DaemonAuthenticationContext;

  try {
    const result = await readHomeOverview({ context: mockContext, auth });
    assert.equal(result.schema, "daemon.gui.home-overview/v1");
    assert.equal(result.ok, true);
    assert.equal(result.repos.length, 5);
    assert.equal(activeReadDispatches, 1, "cold read must dispatch exactly 1 read-worker job per repo");

    const validationErrors = validateHomeOverviewResult(result);
    assert.deepEqual(validationErrors, []);

    const activeOverview = result.repos.find((r) => r.repoId === "repo-active")!;
    assert.equal(activeOverview.status, "online");
    assert.equal(activeOverview.cellState, "attached");
    assert.equal(activeOverview.waitingCount, 2);
    assert.equal(activeOverview.runningCount, 1);
    assert.equal(activeOverview.deliveredCount, 1);
    assert.equal(activeOverview.active, 4);
    assert.equal(activeOverview.inReview, 3);
    assert.equal(activeOverview.blocked, 1);
    assert.equal(activeOverview.decisionsInboxCount, 2);
    assert.deepEqual(activeOverview.awaitingReply, { count: 1, more: true });
    assert.equal(activeOverview.awaitingYou, 5); // submitted(2) + decisionsInbox(2) + awaitingReply(1)
    assert.equal(activeOverview.lastChangedAt, recentIso);
    assert.equal(activeOverview.liveAgents, 1);
    assert.equal(activeOverview.isQuiet, false);
    assert.equal(activeOverview.topMatters.length, 3);
    assert.equal(activeOverview.topMatters[0]!.tag, "等你");
    assert.match(activeOverview.topMatters[0]!.text, /需要你确认主页布局/);
    assert.equal(activeOverview.topMatters[1]!.tag, "待签发");
    assert.equal(activeOverview.topMatters[1]!.taskId, "task_owner_adjudication");
    assert.equal(activeOverview.topMatters[2]!.tag, "写面重叠");
    assert.match(activeOverview.topMatters[2]!.text, /左任务 ↔ 右任务 · packages\/shared\.ts/u);
    assert.equal(activeOverview.surfaceOverlaps?.length, 3);
    assert.equal(activeOverview.surfaceOverlapsTruncated, true);

    const adjudicationOverview = result.repos.find((r) => r.repoId === "repo-adjudication")!;
    assert.equal(adjudicationOverview.status, "online");
    assert.equal(adjudicationOverview.waitingCount, 1);
    assert.equal(adjudicationOverview.topMatters.length, 1);
    assert.equal(adjudicationOverview.topMatters[0]!.tag, "待签发");
    assert.equal(adjudicationOverview.topMatters[0]!.taskId, "task_456");

    const quietOverview = result.repos.find((r) => r.repoId === "repo-quiet")!;
    assert.equal(quietOverview.status, "online");
    assert.equal(quietOverview.waitingCount, 0);
    assert.equal(quietOverview.runningCount, 0);
    assert.equal(quietOverview.deliveredCount, 0);
    assert.equal(quietOverview.active, 0);
    assert.equal(quietOverview.liveAgents, 0);
    assert.equal(quietOverview.isQuiet, true);
    assert.equal(quietOverview.topMatters[0]!.tag, "就绪");

    const offlineOverview = result.repos.find((r) => r.repoId === "repo-offline")!;
    assert.equal(offlineOverview.status, "unavailable");
    assert.equal(offlineOverview.cellState, "unavailable");
    assert.equal(offlineOverview.waitingCount, null);
    assert.equal(offlineOverview.active, null);
    assert.equal(offlineOverview.liveAgents, null);
    assert.equal(offlineOverview.awaitingReply, null);
    assert.equal(offlineOverview.isQuiet, false);
    assert.equal(offlineOverview.unavailableReason, "边缘节点未连接 (replica_unavailable)");
    assert.equal(offlineOverview.topMatters[0]!.tag, "不可达");

    const disabledOverview = result.repos.find((r) => r.repoId === "repo-disabled")!;
    assert.equal(disabledOverview.status, "offline");
    assert.equal(disabledOverview.registrationState, "disabled");
    assert.equal(disabledOverview.active, null);
    assert.equal(disabledOverview.liveAgents, null);
  } finally {
    try {
      removeTempRepository(tempUserRoot);
    } catch (error) {
      consumeKnownError(error);
    }
  }
});

test("home overview: warm watermark hit performs 0 SQLite dispatches while live runtime overlay still updates", async () => {
  const tempUserRoot = path.join(tmpdir(), `ha-home-cache-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(tempUserRoot, { recursive: true });
  writeFileSync(path.join(tempUserRoot, "registry.json"), JSON.stringify(createRegistry([createRepoRow("repo-a")])));

  const cache = createRepoWatermarkReadCache();
  let watermark = 10;
  let sqliteDispatches = 0;
  let nowIso = "2026-11-05T12:00:00.000Z";
  const liveStates = new Map<string, { readonly processAlive: boolean; readonly outputAtMs: number }>([
    ["sess-1", { processAlive: true, outputAtMs: Date.parse("2026-11-05T11:59:00.000Z") }],
  ]);

  const cell: Partial<RepoCell> = {
    status: () => makeAttachedStatus("repo-a", { projectionWatermark: watermark, ledgerRevision: watermark }),
    liveRuntimeActivity: (sid) => liveStates.get(sid) ?? null,
    liveRuntimeSessions: () =>
      [...liveStates.entries()].map(([runtimeSessionId, state]) => ({
        runtimeSessionId,
        processAlive: state.processAlive,
        outputAtMs: state.outputAtMs,
      })),
    readHomeSummary: async (query) => {
      sqliteDispatches += 1;
      return makeEmptySummary({
        watermark,
        windowStartMs: Date.parse(query.since24hIso),
        workspace: {
          active: 2,
          submitted: 1,
          inReview: 0,
          blocked: 0,
          lastChangedAt: "2026-11-05T11:50:00.000Z",
          decisionsInboxCount: 0,
        },
        runtimeGroups: [
          {
            key: "task-1",
            label: "Task 1",
            taskId: "task_1",
            runningCount: 1,
            runningSessionIds: ["sess-1"],
            latestStatus: "running",
            latestActivityAt: "2026-11-05T11:50:00.000Z",
            latestAgentName: "Worker-A",
          },
        ],
        runningSessionIds: ["sess-1"],
      });
    },
  };

  const context: HomeOverviewContext = {
    input: { userRoot: tempUserRoot },
    cells: new Map([["repo-a", cell as RepoCell]]),
    warming: new Map(),
    unavailable: new Map(),
    watermarkReadCache: cache,
    now: () => nowIso,
  };
  const auth = makeUserAuth("alice");

  try {
    // 1. Cold read: 1 SQLite dispatch
    const first = await readHomeOverview({ context, auth });
    assert.equal(sqliteDispatches, 1);
    assert.equal(first.repos[0]!.liveAgents, 1);
    assert.equal(first.repos[0]!.runningCount, 1);
    assert.equal(first.repos[0]!.active, 2);

    // 2. Warm hit: 0 SQLite dispatches; agent stops in live overlay -> liveAgents & runningCount drop immediately
    nowIso = "2026-11-05T12:00:05.000Z";
    liveStates.set("sess-1", { processAlive: false, outputAtMs: Date.parse(nowIso) });
    const second = await readHomeOverview({ context, auth });
    assert.equal(sqliteDispatches, 1, "warm watermark hit must perform 0 SQLite read-worker dispatches");
    assert.equal(second.repos[0]!.liveAgents, 0);
    assert.equal(second.repos[0]!.runningCount, 0);
    assert.equal(second.repos[0]!.active, 2);

    // 3. Warm hit: new live agent starts -> liveAgents & runningCount reflect immediately with 0 SQLite dispatches
    nowIso = "2026-11-05T12:00:10.000Z";
    liveStates.set("sess-2", { processAlive: true, outputAtMs: Date.parse(nowIso) });
    const third = await readHomeOverview({ context, auth });
    assert.equal(sqliteDispatches, 1, "warm watermark hit must still perform 0 SQLite read-worker dispatches");
    assert.equal(third.repos[0]!.liveAgents, 1);
    assert.equal(third.repos[0]!.runningCount, 1);

    // 4. Watermark advances -> cache miss, 1 new SQLite dispatch
    watermark = 11;
    const fourth = await readHomeOverview({ context, auth });
    assert.equal(sqliteDispatches, 2);
    assert.equal(fourth.repos[0]!.active, 2);
  } finally {
    removeTempRepository(tempUserRoot);
  }
});

test("home overview: enforces bounded concurrency = 6 from storageReadPolicy and preserves registry order", async () => {
  assert.equal(storageReadPolicy.defaultValue.homeOverview.maxConcurrency, 6);
  const tempUserRoot = path.join(
    tmpdir(),
    `ha-home-concurrency-test-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(tempUserRoot, { recursive: true });
  const repoIds = Array.from({ length: 15 }, (_, index) => `repo-${String(index).padStart(2, "0")}`);
  writeFileSync(
    path.join(tempUserRoot, "registry.json"),
    JSON.stringify(createRegistry(repoIds.map((id) => createRepoRow(id)))),
  );

  let inFlight = 0;
  let peakInFlight = 0;
  const cells = new Map<string, RepoCell>();
  for (const repoId of repoIds) {
    const cell: Partial<RepoCell> = {
      status: () => makeAttachedStatus(repoId),
      readHomeSummary: async (query) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return makeEmptySummary({ windowStartMs: Date.parse(query.since24hIso) });
      },
    };
    cells.set(repoId, cell as RepoCell);
  }

  try {
    const result = await readHomeOverview({
      context: {
        input: { userRoot: tempUserRoot },
        cells,
        warming: new Map(),
        unavailable: new Map(),
      },
      auth: { transportKind: "unix-socket" },
      timeoutMs: 5_000,
    });
    assert.equal(peakInFlight, 6, "per-repo concurrency must be bounded to storageReadPolicy default (6)");
    assert.deepEqual(
      result.repos.map((r) => r.repoId),
      repoIds,
      "returned repo order must match registry order",
    );
  } finally {
    removeTempRepository(tempUserRoot);
  }
});

test("home overview: enforces auth-before-cache and isolates watermark cache across principals", async () => {
  const tempUserRoot = path.join(tmpdir(), `ha-home-auth-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(tempUserRoot, { recursive: true });
  writeFileSync(path.join(tempUserRoot, "registry.json"), JSON.stringify(createRegistry([createRepoRow("repo-sec")])));

  const cache = createRepoWatermarkReadCache();
  let sqliteDispatches = 0;
  let authChecks = 0;
  const cell: Partial<RepoCell> = {
    status: () => makeAttachedStatus("repo-sec"),
    readHomeSummary: async (query, binding) => {
      sqliteDispatches += 1;
      const viewer = binding?.actor.principal.personId ?? "anon";
      return makeEmptySummary({
        windowStartMs: Date.parse(query.since24hIso),
        agenda: {
          awaitingYou:
            viewer === "alice"
              ? [
                  {
                    relationId: "rel-alice",
                    sourceRef: "task/t1",
                    title: "Alice private question",
                    question: "Confirm?",
                  },
                ]
              : [],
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
          lastChangedAt: null,
          decisionsInboxCount: 0,
        },
      });
    },
  };

  const context: HomeOverviewContext = {
    input: { userRoot: tempUserRoot },
    cells: new Map([["repo-sec", cell as RepoCell]]),
    warming: new Map(),
    unavailable: new Map(),
    watermarkReadCache: cache,
    binding: async (_rootDir, auth) =>
      ({
        actor: { principal: { personId: auth.oidcPrincipal?.personId ?? "unknown" }, executor: null },
        source: "local",
      }) as RepoCellBinding,
    authorizeRepoRead: async ({ binding }) => {
      authChecks += 1;
      if (binding?.actor.principal.personId === "mallory") {
        throw Object.assign(new Error("Access denied for mallory"), { code: "authorization_denied" });
      }
    },
  };

  try {
    // 1. Alice populates watermark cache
    const alice1 = await readHomeOverview({ context, auth: makeUserAuth("alice") });
    assert.equal(sqliteDispatches, 1);
    assert.equal(authChecks, 1);
    assert.equal(alice1.repos[0]!.status, "online");
    assert.equal(alice1.repos[0]!.awaitingReply?.count, 1);

    // 2. Mallory is denied BEFORE cache lookup — never sees Alice's cached summary
    const mallory = await readHomeOverview({ context, auth: makeUserAuth("mallory") });
    assert.equal(authChecks, 2);
    assert.equal(sqliteDispatches, 1, "denied caller must not dispatch SQLite reads");
    assert.equal(mallory.repos[0]!.status, "unavailable");
    assert.equal(mallory.repos[0]!.active, null);
    assert.equal(mallory.repos[0]!.awaitingReply, null);
    assert.match(mallory.repos[0]!.unavailableReason!, /Access denied/);

    // 3. Bob gets isolated cache entry with Bob's own awaitingReply (0, not Alice's 1)
    const bob = await readHomeOverview({ context, auth: makeUserAuth("bob") });
    assert.equal(authChecks, 3);
    assert.equal(sqliteDispatches, 2);
    assert.equal(bob.repos[0]!.status, "online");
    assert.equal(bob.repos[0]!.awaitingReply?.count, 0);

    // 4. Alice repeats -> auth runs before cache, then warm cache hit with 0 SQLite dispatches
    const alice2 = await readHomeOverview({ context, auth: makeUserAuth("alice") });
    assert.equal(authChecks, 4);
    assert.equal(sqliteDispatches, 2);
    assert.equal(alice2.repos[0]!.awaitingReply?.count, 1);
  } finally {
    removeTempRepository(tempUserRoot);
  }
});

test("home overview: timeout gracefully degrades slow repo without blocking others", async () => {
  const tempUserRoot = path.join(tmpdir(), `ha-home-timeout-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(tempUserRoot, { recursive: true });

  const registryData = createRegistry([createRepoRow("repo-slow", { displayName: "Slow Repo" })]);
  writeFileSync(path.join(tempUserRoot, "registry.json"), JSON.stringify(registryData, null, 2));

  const cells = new Map<string, RepoCell>();
  const signals: (AbortSignal | undefined)[] = [];
  const slowCell: Partial<RepoCell> = {
    status: () => makeAttachedStatus("repo-slow"),
    readHomeSummary: async (_query, _binding, signal) => {
      signals.push(signal);
      return new Promise(() => {});
    },
  };
  cells.set("repo-slow", slowCell as RepoCell);

  const mockContext: HomeOverviewContext = {
    input: { userRoot: tempUserRoot },
    cells,
    warming: new Map(),
    unavailable: new Map(),
  };

  const auth = { transportKind: "unix-socket" } as DaemonAuthenticationContext;

  try {
    const result = await readHomeOverview({ context: mockContext, auth, timeoutMs: 100 });
    assert.equal(result.ok, true);
    const slowRepo = result.repos[0]!;
    assert.equal(slowRepo.status, "unavailable");
    assert.match(slowRepo.unavailableReason!, /超时/);
    assert.equal(slowRepo.waitingCount, null);
    assert.equal(slowRepo.active, null);
    assert.equal(slowRepo.liveAgents, null);
    assert.equal(slowRepo.isQuiet, false);
    assert.deepEqual(
      signals.map((signal) => signal?.aborted),
      [true],
    );
  } finally {
    try {
      removeTempRepository(tempUserRoot);
    } catch (error) {
      consumeKnownError(error);
    }
  }
});
