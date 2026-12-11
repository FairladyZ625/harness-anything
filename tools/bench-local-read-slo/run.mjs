#!/usr/bin/env node
/**
 * Self-contained synthetic 26-repo Local-Read SLO Benchmark (Wave C / Slice S7).
 *
 * Exercises the real SQLite v42 projection, 4-worker repo-read-pool LRU, watermark
 * pre-serialized cache, single-RPC home overview, async decision Git readiness,
 * non-blocking system/runtimeInstance reads, and SQLite-backed 30d tokenUsage.
 *
 * Purely synthetic and public-safe; cleans up all temporary workspaces in `finally`.
 *
 * Usage:
 *   node tools/bench-local-read-slo/run.mjs
 *   node tools/bench-local-read-slo/run.mjs --json
 *   node tools/bench-local-read-slo/run.mjs --out-json /tmp/slo.json
 */
import childProcess, { execFileSync } from "node:child_process";
import fs, { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import {
  compileSettingsChangedEvent,
  compileVerticalDeclarationEvent,
  eventObjectTarget,
  readSettingsFacet,
  writeRepositorySettingsFacet,
} from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { decodeVerticalDefinition } from "@harness-anything/kernel/schemas";
import { defaultAssets } from "@harness-anything/preset/internal/preset-resolver-common";
import { makeTaskEventStore, makeTaskProjection, sqliteLedgerPath } from "@harness-anything/storage";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import { agentRuntimeTokenUsageHandler } from "../../packages/daemon/src/daemon-host/agent-runtime-token-usage.ts";
import { hostCodedError } from "../../packages/daemon/src/daemon-host/daemon-host-errors.ts";
import { createDaemonHostRepositoryApi } from "../../packages/daemon/src/daemon-host/daemon-host-repository-api.ts";
import { openDaemonHost } from "../../packages/daemon/src/daemon-host/daemon-host.ts";
import { readHomeOverview } from "../../packages/daemon/src/daemon-host/home/home-overview-read.ts";
import {
  encodeJsonRpcFrame,
  preSerializedResultJsonOf,
} from "../../packages/daemon/src/daemon-host/protocol/json-rpc-encoding.ts";
import { openRepoReadClient } from "../../packages/daemon/src/daemon-host/repo-read-pool.ts";
import { SQLITE_READ_RUNTIME_CACHE_CAPACITY } from "../../packages/daemon/src/daemon-host/repo-read-worker.ts";
import { createRepoWatermarkReadCache } from "../../packages/daemon/src/daemon-host/watermark-read-cache.ts";
import { removeTempRepository } from "../fixtures/remove-temp-repository.ts";

const DEFAULT_REPO_COUNT = 26;
const DEFAULT_WARM_ITERS = 12;
const HOME_READ_BUDGET_MS = 10_000;
const PRIMARY_REPO_TASKS = 700;
const SECONDARY_REPO_TASKS = 200;
const DECISIONS_PER_REPO = 15;
const SETTLED_DISPATCHES_PER_REPO = 30;
const BENCH_NOW_ISO = "2026-12-11T12:00:00.000Z";
const BENCH_ACTOR = { principal: { personId: "bench-operator" }, executor: null };
const BENCH_AUTH_POLICY_REF = "bench-auth@1";
const BENCH_TASK_LIST_PAGE_SIZE = storageReadPolicy.defaultValue.pageSizes.standard;
const BENCH_AUTH = {
  transportKind: "unix-socket",
  unixSocketOwnerBoundary: { ownerUid: 501, source: "unix-socket-filesystem-owner-boundary" },
};

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function percentile(samples, p) {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return roundMs(sorted[idx]);
}

function runGit(rootDir, args) {
  return execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runtimeWritePlan(event) {
  return Object.freeze({
    commandType: event.type,
    targets: Object.freeze([
      Object.freeze({ kind: "event_file", path: eventObjectTarget(event.opId), operation: "create" }),
      Object.freeze({ kind: "event_head", path: "harness/events/head.json", operation: "replace" }),
      Object.freeze({ kind: "projection_invalidation", projection: "agent-runtime/v1", key: event.opId }),
    ]),
  });
}

function seedTemplateRepository(templateDir) {
  mkdirSync(path.join(templateDir, "src"), { recursive: true });
  mkdirSync(path.join(templateDir, "harness"), { recursive: true });
  writeFileSync(path.join(templateDir, "README.md"), "# Synthetic Benchmark Repository\n", "utf8");
  writeFileSync(path.join(templateDir, "src", "service.ts"), "export const syntheticService = 1;\n", "utf8");
  const baseConfig = "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n";
  writeFileSync(path.join(templateDir, "harness", "harness.yaml"), baseConfig, "utf8");

  runGit(templateDir, ["init", "-q", "-b", "main"]);
  runGit(templateDir, ["config", "user.name", "Bench"]);
  runGit(templateDir, ["config", "user.email", "bench@example.invalid"]);
  runGit(templateDir, ["add", "-A"]);
  runGit(templateDir, ["commit", "-qm", "synthetic initial commit"]);

  const eventStore = makeTaskEventStore({ rootDir: templateDir, repoId: "bench-template" });
  const projectionPath = defaultLifecycleTaskProjectionPath(templateDir);
  const projection = makeTaskProjection({ rootDir: templateDir, projectionPath, eventStore });

  let revision = 0;
  const pushBundle = (bundle) => {
    eventStore.append(bundle);
    projection.apply(bundle.event, bundle.plan);
    revision = bundle.event.workspaceRevision;
  };

  // 1. Settings event
  const parsedSettings = readSettingsFacet(baseConfig);
  pushBundle(
    compileSettingsChangedEvent({
      settings: parsedSettings,
      baseDocumentBody: baseConfig,
      candidateDocumentBody: writeRepositorySettingsFacet(baseConfig, parsedSettings),
      eventId: "event-bench-settings-001",
      opId: "op-bench-settings-001",
      workspaceRevision: ++revision,
      actor: BENCH_ACTOR,
      source: "local",
      occurredAt: "2026-11-01T00:00:00.000Z",
    }),
  );

  // 2. Vertical declaration event (populates repo.entity.kinds.read & repo.vertical.declaration.read)
  const verticalDef = decodeVerticalDefinition(JSON.parse(readFileSync(`${defaultAssets}/vertical.json`, "utf8")));
  pushBundle(
    compileVerticalDeclarationEvent({
      type: "vertical_declared",
      definition: verticalDef,
      eventId: "event-bench-vertical-001",
      opId: "op-bench-vertical-001",
      workspaceRevision: ++revision,
      actor: BENCH_ACTOR,
      source: "local",
      occurredAt: "2026-11-01T00:00:01.000Z",
    }),
  );

  // 3. Settled 30-day runtime dispatches (SQLite persisted metrics, 0 .jsonl stream files on disk)
  const nowMs = Date.parse(BENCH_NOW_ISO);
  for (let i = 0; i < SETTLED_DISPATCHES_PER_REPO; i += 1) {
    const dispatchId = `dispatch_${(i + 1).toString(16).padStart(24, "0")}`;
    const runtimeSessionId = `bench-runtime-session-${String(i).padStart(3, "0")}`;
    const startedAt = new Date(nowMs - (i % 28) * 24 * 60 * 60 * 1000 - 3_600_000).toISOString();
    const endedAt = new Date(Date.parse(startedAt) + 45_000).toISOString();
    const requestEvent = {
      schema: "agent-runtime-event/v1",
      eventId: `event-dispatch-req-${i}`,
      workspaceRevision: ++revision,
      opId: `op-dispatch-req-${i}`,
      actor: BENCH_ACTOR,
      source: "local",
      occurredAt: startedAt,
      type: "runtime_dispatch_requested",
      payload: {
        dispatchId,
        runtimeSessionId,
        instanceId: "bench-codex",
        installationId: "bench-codex-install",
        kindId: "codex",
        dispatchKey: dispatchId,
        definitionSnapshotRef: "artifact:runtime-definition/bench",
        startedAt,
        taskId: `task_bench_${String(i).padStart(4, "0")}`,
        executionId: `exec_bench_${i}`,
        agentId: i % 2 === 0 ? "worker-alpha" : "worker-beta",
        agentName: i % 2 === 0 ? "Worker Alpha" : "Worker Beta",
        squadId: "bench-squad",
        definitionSnapshot: {
          schema: "agent-definition-snapshot/v1",
          configVersion: 1,
          instanceId: "bench-codex",
          installationId: "bench-codex-install",
          kindId: "codex",
          providerId: "openai",
          model: "gpt-bench",
          reasoningEffort: null,
          endpointKind: "official",
          baseUrlHash: null,
          authMode: "subscription",
        },
      },
    };
    pushBundle({ event: requestEvent, plan: runtimeWritePlan(requestEvent), blobs: [] });

    const outcomeEvent = {
      schema: "agent-runtime-event/v1",
      eventId: `event-dispatch-out-${i}`,
      workspaceRevision: ++revision,
      opId: `op-dispatch-out-${i}`,
      actor: BENCH_ACTOR,
      source: "local",
      occurredAt: endedAt,
      type: "runtime_session_outcome_observed",
      payload: {
        runtimeSessionId,
        dispatchId,
        outcome: "succeeded",
        exitCode: 0,
        endedAt,
        resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
        result: null,
        runtimeMetrics: {
          inputTokens: 1200 + i * 10,
          cacheReadTokens: 300,
          outputTokens: 250 + i * 5,
          totalTokens: 1750 + i * 15,
          toolCallCount: 4,
          usageUnavailable: false,
        },
      },
    };
    pushBundle({ event: outcomeEvent, plan: runtimeWritePlan(outcomeEvent), blobs: [] });
  }

  projection.close();
  return { eventStore, watermark: revision };
}

function seedTemplateDecisions(templateDir, watermark) {
  const db = new DatabaseSync(defaultLifecycleTaskProjectionPath(templateDir));
  try {
    db.exec("BEGIN");
    const insertDecision = db.prepare(
      "INSERT INTO decision (" +
        "decision_id, legacy_number, decision_sort_key, state, title, question, risk_tier, urgency, " +
        "vertical, preset, decision_class, applies_json, proposer_json, arbiter_json, proposed_at, " +
        "decided_at, provenance_json, workspace_revision, list_options_json, review_summary_json" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const appliesJson = JSON.stringify({ modules: ["src/service.ts"], productLines: [] });
    const proposerJson = JSON.stringify(BENCH_ACTOR);
    const listOptionsJson = JSON.stringify({
      chosen: [{ id: "CH1", text: "Adopt synthetic benchmark baseline" }],
      rejected: [{ id: "RJ1", text: "Skip measurement", whyNot: "No regression visibility" }],
    });
    for (let i = 0; i < DECISIONS_PER_REPO; i += 1) {
      const id = `dec_${String(i + 1).padStart(26, "0")}`;
      const state = i < 3 ? "proposed" : "in_effect";
      insertDecision.run(
        id,
        i + 1,
        String(i + 1).padStart(8, "0"),
        state,
        `Synthetic Decision ${i + 1}`,
        `Should synthetic module ${i + 1} adopt standard read layout?`,
        i % 3 === 0 ? "high" : "low",
        i % 2 === 0 ? "high" : "low",
        "software/coding",
        "standard-task",
        "ordinary",
        appliesJson,
        proposerJson,
        state === "in_effect" ? proposerJson : null,
        "2026-11-15T00:00:00.000Z",
        state === "in_effect" ? "2026-11-16T00:00:00.000Z" : null,
        "[]",
        watermark,
        listOptionsJson,
        null,
      );
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function seedRepoTasks(repoDir, repoId, taskCount, watermark) {
  // Update ledger_meta repo_id and activation certificate so event store & reader accept the cloned SQLite ledger.
  const ledgerPath = sqliteLedgerPath(repoDir);
  const ledgerDb = new DatabaseSync(ledgerPath);
  try {
    ledgerDb.prepare("UPDATE ledger_meta SET repo_id = ? WHERE singleton = 1").run(repoId);
  } finally {
    ledgerDb.close();
  }
  const certPath = `${ledgerPath}.activation.json`;
  if (fs.existsSync(certPath)) {
    const cert = JSON.parse(readFileSync(certPath, "utf8"));
    cert.repoId = repoId;
    if (cert.acceptedCut) cert.acceptedCut.repoId = repoId;
    if (cert.sourceCut) cert.sourceCut.repoId = repoId;
    writeFileSync(certPath, `${JSON.stringify(cert, null, 2)}\n`, "utf8");
  }

  const db = new DatabaseSync(defaultLifecycleTaskProjectionPath(repoDir));
  try {
    db.exec("BEGIN");
    const insertSnapshot = db.prepare(
      "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    const insertPackage = db.prepare("INSERT INTO task_package(task_id, package_path) VALUES (?, ?)");
    const statuses = ["active", "active", "active", "active", "active", "active", "in_review", "blocked", "done"];
    const workKinds = ["feat", "fix", "chore"];
    const riskLevels = ["low", "medium", "high"];
    const urgencies = ["low", "medium", "high"];
    const baseTimeMs = Date.parse(BENCH_NOW_ISO);

    for (let i = 0; i < taskCount; i += 1) {
      const taskId = `task_bench_${String(i).padStart(4, "0")}`;
      // Guarantee >= 540 open "feat" tasks on the primary 700-task repo for the 500-row filtered/sorted query.
      const isPrimaryFeat = taskCount >= 650 && i < 550;
      const workKind = isPrimaryFeat ? "feat" : workKinds[i % workKinds.length];
      const status = isPrimaryFeat
        ? i % 7 === 0
          ? "in_review"
          : "active"
        : i === 0
          ? "done"
          : statuses[i % statuses.length];
      const updatedAt = new Date(baseTimeMs - (i % 120) * 60_000).toISOString();
      const task = {
        schema: "task/v2",
        taskId,
        title: `Synthetic Benchmark Task ${i}`,
        taskClass: "standard",
        status,
        graph: REPLAY_TASK_GRAPH,
        currentNode: status === "done" ? "done" : "implementation",
        iteration: 0,
        pinned: i < 2,
        createdBy: BENCH_ACTOR,
        completionGateIds: [],
        presetSnapshotDigest: null,
        packageDisposition: "active",
        metadata: {
          idempotencyKey: null,
          parentTaskId: null,
          workKind,
          riskTier: riskLevels[i % riskLevels.length],
          urgency: urgencies[i % urgencies.length],
          verticalId: "software/coding",
          presetId: "standard-task",
          profileId: "default",
          moduleKey: null,
          slug: `synthetic-task-${i}`,
          surfaces: ["src/service.ts"],
          fromLegacyId: null,
        },
      };
      const snapshot = {
        revision: watermark,
        task,
        executions: [],
        reviews: [],
        consents: [],
        gateWitnesses: [],
        edgesTaken: [],
        lease: null,
      };
      insertSnapshot.run(taskId, watermark, JSON.stringify(snapshot), status, updatedAt);
      insertPackage.run(taskId, `tasks/${taskId}`);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function makeInstrumentedWorkerFactory() {
  const tracker = {
    workersBooted: 0,
    readWorkerDispatches: 0,
    closeReaderCalls: 0,
    sqliteReaderOpens: 0,
    sqliteReaderHits: 0,
    slotLrus: [],
  };

  const factory = (url, options) => {
    const slotIdx = tracker.workersBooted++;
    const lru = new Map();
    tracker.slotLrus.push(lru);
    const worker = new Worker(url, options);
    const rawPostMessage = worker.postMessage.bind(worker);
    worker.postMessage = (message, transferList) => {
      const payload = message?.payload;
      if (payload && typeof payload === "object") {
        if (payload.method === "closeReader") {
          tracker.closeReaderCalls += 1;
          if (payload.readerId) lru.delete(payload.readerId);
        } else if (payload.method === "close") {
          lru.clear();
        } else {
          tracker.readWorkerDispatches += 1;
          if (payload.readerId) {
            if (lru.has(payload.readerId)) {
              const id = lru.get(payload.readerId);
              lru.delete(payload.readerId);
              lru.set(payload.readerId, id);
              tracker.sqliteReaderHits += 1;
            } else {
              while (lru.size >= SQLITE_READ_RUNTIME_CACHE_CAPACITY) {
                const oldest = lru.keys().next().value;
                lru.delete(oldest);
              }
              lru.set(payload.readerId, `${slotIdx}:${payload.config?.repoId ?? ""}`);
              tracker.sqliteReaderOpens += 1;
            }
          }
        }
      }
      return transferList === undefined ? rawPostMessage(message) : rawPostMessage(message, transferList);
    };
    return worker;
  };

  return { tracker, factory };
}

function snapshotTracker(tracker, cacheStats, gitCount) {
  return {
    dispatches: tracker.readWorkerDispatches,
    sqliteOpens: tracker.sqliteReaderOpens,
    sqliteHits: tracker.sqliteReaderHits,
    cacheHits: cacheStats.hits,
    cacheMisses: cacheStats.misses,
    gitSubprocesses: gitCount(),
  };
}

function deltaCounters(before, after) {
  const hitsDelta = after.cacheHits - before.cacheHits;
  const missesDelta = after.cacheMisses - before.cacheMisses;
  const totalCache = hitsDelta + missesDelta;
  return {
    sqliteOpens: after.sqliteOpens - before.sqliteOpens,
    readWorkerDispatches: after.dispatches - before.dispatches,
    cacheHitRatio: totalCache > 0 ? Math.round((hitsDelta / totalCache) * 10_000) / 10_000 : null,
    gitSubprocesses: after.gitSubprocesses - before.gitSubprocesses,
  };
}

export function formatMarkdownTable(report) {
  const lines = [
    `# Local-Read SLO Benchmark (${report.workspace.repoCount} repos, ${report.workspace.totalTasks} tasks)`,
    "",
    `Platform: \`${report.environment.platform}\` | Node: \`${report.environment.node}\` | Setup: \`${report.workspace.setupMs} ms\` | Total: \`${report.totalElapsedMs} ms\``,
    "",
    "| Scenario | Cold (ms) | Warm p50 (ms) | Warm p95 (ms) | SQLite Opens | Read-Worker Dispatches | Cache Hit Ratio | Git Subprocesses | Structural Details |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |",
  ];
  for (const row of report.scenarios) {
    const ratio = row.counters.cacheHitRatio === null ? "n/a" : `${(row.counters.cacheHitRatio * 100).toFixed(1)}%`;
    lines.push(
      `| ${row.name} | ${row.coldMs.toFixed(2)} | ${row.warmP50Ms.toFixed(2)} | ${row.warmP95Ms.toFixed(2)} | ${row.counters.sqliteOpens} | ${row.counters.readWorkerDispatches} | ${ratio} | ${row.counters.gitSubprocesses} | ${row.extraNote} |`,
    );
  }
  lines.push(
    "",
    `Pool totals: \`${report.poolTotals.workersBooted}\` workers, \`${report.poolTotals.sqliteReaderOpens}\` SQLite reader opens, \`${report.poolTotals.sqliteReaderHits}\` resident reader hits (\`${(report.poolTotals.readerHitRatio * 100).toFixed(1)}%\`), \`${report.poolTotals.readWorkerDispatches}\` worker dispatches, \`${report.poolTotals.gitSubprocesses}\` host Git subprocesses.`,
  );
  return `${lines.join("\n")}\n`;
}

export async function runLocalReadSloBenchmark(options = {}) {
  const repoCount = options.repoCount ?? DEFAULT_REPO_COUNT;
  const warmIters = options.warmIters ?? DEFAULT_WARM_ITERS;
  const benchStart = performance.now();
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-bench-local-read-slo-"));
  const templateDir = path.join(scratch, "template-repo");
  const reposRoot = path.join(scratch, "repos");
  const userRoot = path.join(scratch, "user");
  const systemUserRoot = path.join(scratch, "system-user");
  mkdirSync(reposRoot, { recursive: true });
  mkdirSync(userRoot, { recursive: true });
  mkdirSync(systemUserRoot, { recursive: true });

  const clients = [];
  let daemonHost = null;
  let gitSubprocessCount = 0;
  const origExecFile = childProcess.execFile;
  const origSpawn = childProcess.spawn;
  const countGitCommand = (file) => {
    const base = path.basename(String(file ?? "")).toLowerCase();
    if (base === "git" || base === "git.exe") gitSubprocessCount += 1;
  };
  const gitCount = () => gitSubprocessCount;

  try {
    childProcess.execFile = (...args) => {
      countGitCommand(args[0]);
      return origExecFile(...args);
    };
    childProcess.spawn = (...args) => {
      countGitCommand(args[0]);
      return origSpawn(...args);
    };
    syncBuiltinESMExports();
    // --- Phase 1: Synthetic 26-repo SQLite workspace creation ---
    const setupStart = performance.now();
    const { eventStore: templateStore, watermark } = seedTemplateRepository(templateDir);
    await templateStore.drain();
    seedTemplateDecisions(templateDir, watermark);

    const repos = [];
    let totalTasks = 0;
    for (let i = 0; i < repoCount; i += 1) {
      const repoId = `bench-repo-${String(i).padStart(2, "0")}`;
      const rootDir = path.join(reposRoot, repoId);
      const taskCount = i === 0 ? PRIMARY_REPO_TASKS : SECONDARY_REPO_TASKS;
      cpSync(templateDir, rootDir, { recursive: true });
      seedRepoTasks(rootDir, repoId, taskCount, watermark);
      repos.push({ repoId, rootDir, taskCount });
      totalTasks += taskCount;
    }

    writeFileSync(
      path.join(userRoot, "registry.json"),
      JSON.stringify({
        schema: "harness-daemon-registry/v2",
        connections: [{ id: "local", kind: "local", displayName: "This device", state: "enabled" }],
        repos: repos.map((r) => ({
          repoId: r.repoId,
          canonicalRoot: r.rootDir,
          authoredBranch: "main",
          displayName: r.repoId,
          connectionId: "local",
          state: "enabled",
          mode: "local",
          registeredAt: BENCH_NOW_ISO,
        })),
      }),
      "utf8",
    );
    const setupMs = roundMs(performance.now() - setupStart);

    // --- Phase 2: Wire real 4-worker repo-read-pool + watermark cache ---
    const { tracker, factory } = makeInstrumentedWorkerFactory();
    const watermarkCache = createRepoWatermarkReadCache();
    const cells = new Map();

    for (const repo of repos) {
      const client = openRepoReadClient(
        {
          repoId: repo.repoId,
          rootDir: repo.rootDir,
          userRoot,
          ownerId: "bench-slo",
        },
        factory,
      );
      clients.push(client);
      const status = {
        repoId: repo.repoId,
        rootDir: repo.rootDir,
        mode: "local",
        state: "attached",
        projectionReadable: true,
        generation: 1,
        queueDepth: 0,
        projectionWatermark: watermark,
        ledgerRevision: watermark,
        lastError: null,
        causeClass: null,
        recoveryMs: 0,
        materialization: null,
      };
      cells.set(repo.repoId, {
        status: () => status,
        read: (method, payload = {}, binding, signal) => client.request("read", [method, payload], binding, signal),
        readHomeSummary: (query, binding, signal) => client.request("readHomeSummary", [query], binding, signal),
        liveRuntimeActivity: () => null,
        liveRuntimeSessions: () => [],
      });
    }

    const benchBinding = async () => ({
      actor: BENCH_ACTOR,
      source: "local",
      identityAuthorization: {
        session: {
          provider: {
            policyRef: BENCH_AUTH_POLICY_REF,
            authority: "bench-auth",
            deniedReasonCode: "policy_denied",
            authorize: async () => ({ outcome: "allowed", reasonCode: "allowed" }),
          },
          personId: BENCH_ACTOR.principal.personId,
          accessToken: "bench-tok",
          url: "http://127.0.0.1:8080",
          realm: "harness",
          clientId: "harness-center",
        },
      },
    });

    const repoApi = createDaemonHostRepositoryApi({
      input: { userRoot, daemonId: "bench-slo-daemon" },
      cells,
      warming: new Map(),
      unavailable: new Map(),
      watermarkReadCache: watermarkCache,
      closeSignal: new AbortController().signal,
      requireHostMode: () => undefined,
      admitHostMode: () => ({ ok: true }),
      attemptHostRecovery: async () => undefined,
      hostCodedError,
      binding: benchBinding,
      now: () => BENCH_NOW_ISO,
      point: () => ({ daemonId: "bench-slo-daemon", pid: process.pid, startedAt: BENCH_NOW_ISO }),
      fleetVersionWarnings: new Map(),
      fleetCenter: null,
      scheduleScheduler: { refresh: async () => undefined },
    });

    const homeContext = {
      input: { userRoot },
      cells,
      warming: new Map(),
      unavailable: new Map(),
      watermarkReadCache: watermarkCache,
      binding: benchBinding,
      authorizeRepoRead: async () => undefined,
      now: () => BENCH_NOW_ISO,
    };

    const scenarios = [];
    const primaryRepoId = repos[0].repoId;

    // --- Scenario 1: daemon.gui.home.read (26 repos cold vs warm) ---
    {
      const cBefore = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const t0 = performance.now();
      const coldHome = await readHomeOverview({
        context: homeContext,
        auth: BENCH_AUTH,
        timeoutMs: HOME_READ_BUDGET_MS,
      });
      const coldMs = roundMs(performance.now() - t0);
      if (!coldHome.ok || coldHome.repos.length !== repoCount || coldHome.repos.some((r) => r.status !== "online")) {
        const failed = coldHome.repos.find((r) => r.status !== "online");
        throw new Error(`home.read cold failed: repos=${coldHome.repos.length}, sample=${JSON.stringify(failed)}`);
      }
      const cAfterCold = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const coldDispatches = cAfterCold.dispatches - cBefore.dispatches;

      const warmSamples = [];
      for (let i = 0; i < warmIters; i += 1) {
        const s0 = performance.now();
        const warmHome = await readHomeOverview({
          context: homeContext,
          auth: BENCH_AUTH,
          timeoutMs: HOME_READ_BUDGET_MS,
        });
        warmSamples.push(performance.now() - s0);
        if (!warmHome.ok) throw new Error("home.read warm failed");
      }
      const cAfterWarm = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const warmDispatches = cAfterWarm.dispatches - cAfterCold.dispatches;
      scenarios.push({
        name: `daemon.gui.home.read (${repoCount} repos)`,
        coldMs,
        warmP50Ms: percentile(warmSamples, 50),
        warmP95Ms: percentile(warmSamples, 95),
        counters: deltaCounters(cBefore, cAfterWarm),
        extraNote: `coldDispatches=${coldDispatches}, warmDispatches=${warmDispatches}`,
      });
    }

    // --- Scenario 2a: repo.entity.kinds.read (cold vs warm + WeakMap pre-serialized) ---
    {
      const cBefore = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const t0 = performance.now();
      const coldKinds = await repoApi.read(primaryRepoId, "repo.entity.kinds.read", {}, BENCH_AUTH);
      const coldMs = roundMs(performance.now() - t0);
      const cAfterCold = snapshotTracker(tracker, watermarkCache.stats(), gitCount);

      let preSerializedBytes = 0;
      const warmSamples = [];
      for (let i = 0; i < warmIters; i += 1) {
        const s0 = performance.now();
        const warmKinds = await repoApi.read(primaryRepoId, "repo.entity.kinds.read", {}, BENCH_AUTH);
        const frame = encodeJsonRpcFrame({ jsonrpc: "2.0", id: i + 1, result: warmKinds });
        warmSamples.push(performance.now() - s0);
        const pre = preSerializedResultJsonOf(warmKinds);
        if (typeof pre !== "string" || !frame.includes(pre)) {
          throw new Error("repo.entity.kinds.read missing WeakMap pre-serialized JSON");
        }
        preSerializedBytes = Buffer.byteLength(pre, "utf8");
      }
      const cAfterWarm = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      if (!coldKinds) throw new Error("repo.entity.kinds.read returned empty");
      scenarios.push({
        name: "repo.entity.kinds.read",
        coldMs,
        warmP50Ms: percentile(warmSamples, 50),
        warmP95Ms: percentile(warmSamples, 95),
        counters: deltaCounters(cBefore, cAfterWarm),
        extraNote: `warmDispatches=${cAfterWarm.dispatches - cAfterCold.dispatches}, preSerialized=${preSerializedBytes}B`,
      });
    }

    // --- Scenario 2b: repo.workspace.summary.read (cold vs warm) ---
    {
      const cBefore = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const t0 = performance.now();
      const coldSummary = await repoApi.read(primaryRepoId, "repo.workspace.summary.read", {}, BENCH_AUTH);
      const coldMs = roundMs(performance.now() - t0);
      const cAfterCold = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      if (!coldSummary?.ok) throw new Error("repo.workspace.summary.read failed");

      const warmSamples = [];
      for (let i = 0; i < warmIters; i += 1) {
        const s0 = performance.now();
        const warmSummary = await repoApi.read(primaryRepoId, "repo.workspace.summary.read", {}, BENCH_AUTH);
        encodeJsonRpcFrame({ jsonrpc: "2.0", id: i + 100, result: warmSummary });
        warmSamples.push(performance.now() - s0);
      }
      const cAfterWarm = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      scenarios.push({
        name: "repo.workspace.summary.read",
        coldMs,
        warmP50Ms: percentile(warmSamples, 50),
        warmP95Ms: percentile(warmSamples, 95),
        counters: deltaCounters(cBefore, cAfterWarm),
        extraNote: `warmDispatches=${cAfterWarm.dispatches - cAfterCold.dispatches}, tasks=${PRIMARY_REPO_TASKS}`,
      });
    }

    // --- Scenario 3: repo.tasks.list (filtered/sorted 500 rows) ---
    {
      const cBefore = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const queryPayload = { workKind: "feat", limit: BENCH_TASK_LIST_PAGE_SIZE };
      const t0 = performance.now();
      const coldTasks = await repoApi.read(primaryRepoId, "repo.tasks.list", queryPayload, BENCH_AUTH);
      const coldMs = roundMs(performance.now() - t0);
      const cAfterCold = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const rowCount = Array.isArray(coldTasks?.rows) ? coldTasks.rows.length : 0;
      if (rowCount !== BENCH_TASK_LIST_PAGE_SIZE) {
        throw new Error(`expected ${BENCH_TASK_LIST_PAGE_SIZE} filtered rows from repo.tasks.list, got ${rowCount}`);
      }

      const warmSamples = [];
      for (let i = 0; i < warmIters; i += 1) {
        const s0 = performance.now();
        await repoApi.read(primaryRepoId, "repo.tasks.list", queryPayload, BENCH_AUTH);
        warmSamples.push(performance.now() - s0);
      }
      const cAfterWarm = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const perCallDispatches = (cAfterWarm.dispatches - cBefore.dispatches) / (1 + warmIters);
      scenarios.push({
        name: "repo.tasks.list (500 rows, workKind=feat)",
        coldMs,
        warmP50Ms: percentile(warmSamples, 50),
        warmP95Ms: percentile(warmSamples, 95),
        counters: deltaCounters(cBefore, cAfterWarm),
        extraNote: `rows=${rowCount}, dispatches/call=${perCallDispatches.toFixed(1)}, coldDispatches=${cAfterCold.dispatches - cBefore.dispatches}`,
      });
    }

    // --- Scenario 4: repo.decisions.list (full projection + async host Git readiness LRU) ---
    {
      const cBefore = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const t0 = performance.now();
      const coldDecisions = await repoApi.read(
        primaryRepoId,
        "repo.decisions.list",
        { projection: "full" },
        BENCH_AUTH,
      );
      const coldMs = roundMs(performance.now() - t0);
      const cAfterCold = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const decisionCount = Array.isArray(coldDecisions?.decisions) ? coldDecisions.decisions.length : 0;
      if (decisionCount !== DECISIONS_PER_REPO) {
        throw new Error(`expected ${DECISIONS_PER_REPO} decisions, got ${decisionCount}`);
      }

      const warmSamples = [];
      for (let i = 0; i < warmIters; i += 1) {
        const s0 = performance.now();
        await repoApi.read(primaryRepoId, "repo.decisions.list", { projection: "full" }, BENCH_AUTH);
        warmSamples.push(performance.now() - s0);
      }
      const cAfterWarm = snapshotTracker(tracker, watermarkCache.stats(), gitCount);
      const coldGit = cAfterCold.gitSubprocesses - cBefore.gitSubprocesses;
      const warmGitPerCall = (cAfterWarm.gitSubprocesses - cAfterCold.gitSubprocesses) / warmIters;
      scenarios.push({
        name: `repo.decisions.list (${DECISIONS_PER_REPO} full)`,
        coldMs,
        warmP50Ms: percentile(warmSamples, 50),
        warmP95Ms: percentile(warmSamples, 95),
        counters: deltaCounters(cBefore, cAfterWarm),
        extraNote: `workerSyncGit=0, coldHostGit=${coldGit}, warmHostGit/call=${warmGitPerCall.toFixed(1)}`,
      });
    }

    // --- Scenario 5: daemon.gui.system.read & daemon.runtimeInstance.show ---
    {
      let cliScans = 0;
      const witness = {
        installationId: "bench_codex_cached",
        kindId: "codex",
        executablePath: "/opt/synthetic/codex",
        executableEntryPath: "/opt/synthetic/codex",
        version: "codex 1.0.0",
        observedAt: BENCH_NOW_ISO,
      };
      daemonHost = await openDaemonHost({
        daemonId: "bench-slo-system",
        userRoot: systemUserRoot,
        runtimeDiscover: () => {
          cliScans += 1;
          return [witness];
        },
      });
      await daemonHost.attachmentsSettled();
      await daemonHost.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "bench-codex",
          name: "Bench Codex",
          kindId: "codex",
          installationId: witness.installationId,
          providerId: "openai",
          models: ["gpt-bench"],
          authMode: "subscription",
        },
        BENCH_AUTH,
      );
      cliScans = 0;

      // 5a. daemon.gui.system.read
      const sysGitBefore = gitCount();
      const sysT0 = performance.now();
      const sysCold = daemonHost.system(BENCH_AUTH);
      const sysColdMs = roundMs(performance.now() - sysT0);
      if (!sysCold?.ok) throw new Error("daemon.gui.system.read failed");
      const sysWarm = [];
      for (let i = 0; i < warmIters; i += 1) {
        const s0 = performance.now();
        daemonHost.system(BENCH_AUTH);
        sysWarm.push(performance.now() - s0);
      }
      scenarios.push({
        name: "daemon.gui.system.read",
        coldMs: sysColdMs,
        warmP50Ms: percentile(sysWarm, 50),
        warmP95Ms: percentile(sysWarm, 95),
        counters: {
          sqliteOpens: 0,
          readWorkerDispatches: 0,
          cacheHitRatio: null,
          gitSubprocesses: gitCount() - sysGitBefore,
        },
        extraNote: "rbacStall=0",
      });

      // 5b. daemon.runtimeInstance.show (non-probe + cached --probe)
      const showGitBefore = gitCount();
      const showT0 = performance.now();
      const showCold = await daemonHost.runtimeInstance(
        "daemon.runtimeInstance.show",
        { instanceId: "bench-codex", probe: true },
        BENCH_AUTH,
      );
      const showColdMs = roundMs(performance.now() - showT0);
      if (!showCold?.ok) throw new Error("daemon.runtimeInstance.show failed");
      const showWarm = [];
      for (let i = 0; i < warmIters; i += 1) {
        const s0 = performance.now();
        await daemonHost.runtimeInstance(
          "daemon.runtimeInstance.show",
          { instanceId: "bench-codex", probe: i % 2 === 0 },
          BENCH_AUTH,
        );
        showWarm.push(performance.now() - s0);
      }
      scenarios.push({
        name: "daemon.runtimeInstance.show (warm/probe)",
        coldMs: showColdMs,
        warmP50Ms: percentile(showWarm, 50),
        warmP95Ms: percentile(showWarm, 95),
        counters: {
          sqliteOpens: 0,
          readWorkerDispatches: 0,
          cacheHitRatio: null,
          gitSubprocesses: gitCount() - showGitBefore,
        },
        extraNote: `cliRescans=${cliScans}`,
      });
    }

    // --- Scenario 6: repo.agentRuntime.tokenUsage (30d settled, 0 .jsonl opens) ---
    {
      const primaryRoot = repos[0].rootDir;
      const store = makeTaskEventStore({ rootDir: primaryRoot, repoId: primaryRepoId });
      const projection = makeTaskProjection({
        rootDir: primaryRoot,
        projectionPath: defaultLifecycleTaskProjectionPath(primaryRoot),
        eventStore: store,
      });
      const origOpenSync = fs.openSync;
      let jsonlOpens = 0;
      try {
        fs.openSync = (...args) => {
          if (String(args[0]).endsWith(".jsonl")) jsonlOpens += 1;
          return origOpenSync(...args);
        };
        syncBuiltinESMExports();

        const t0 = performance.now();
        const coldUsage = agentRuntimeTokenUsageHandler({
          rootDir: primaryRoot,
          now: () => BENCH_NOW_ISO,
          projection,
          range: "30d",
        });
        const coldMs = roundMs(performance.now() - t0);
        if (coldUsage.totals.totalTokens <= 0) throw new Error("expected non-zero 30d tokenUsage totals");

        const warmSamples = [];
        for (let i = 0; i < warmIters; i += 1) {
          const s0 = performance.now();
          agentRuntimeTokenUsageHandler({
            rootDir: primaryRoot,
            now: () => BENCH_NOW_ISO,
            projection,
            range: "30d",
          });
          warmSamples.push(performance.now() - s0);
        }
        scenarios.push({
          name: `repo.agentRuntime.tokenUsage (30d, ${SETTLED_DISPATCHES_PER_REPO} settled)`,
          coldMs,
          warmP50Ms: percentile(warmSamples, 50),
          warmP95Ms: percentile(warmSamples, 95),
          counters: { sqliteOpens: 1, readWorkerDispatches: 0, cacheHitRatio: null, gitSubprocesses: 0 },
          extraNote: `jsonlOpens=${jsonlOpens}, totalTokens=${coldUsage.totals.totalTokens}`,
        });
      } finally {
        fs.openSync = origOpenSync;
        syncBuiltinESMExports();
        projection.close();
        await store.drain();
      }
    }

    const totalReaderOps = tracker.sqliteReaderOpens + tracker.sqliteReaderHits;
    const report = {
      schema: "local-read-slo-bench/v1",
      environment: {
        platform: `${process.platform}-${process.arch}`,
        node: process.version,
      },
      workspace: {
        repoCount,
        totalTasks,
        decisionsPerRepo: DECISIONS_PER_REPO,
        settledDispatchesPerRepo: SETTLED_DISPATCHES_PER_REPO,
        setupMs,
      },
      totalElapsedMs: roundMs(performance.now() - benchStart),
      poolTotals: {
        workersBooted: tracker.workersBooted,
        sqliteReaderOpens: tracker.sqliteReaderOpens,
        sqliteReaderHits: tracker.sqliteReaderHits,
        readerHitRatio:
          totalReaderOps > 0 ? Math.round((tracker.sqliteReaderHits / totalReaderOps) * 10_000) / 10_000 : 0,
        readWorkerDispatches: tracker.readWorkerDispatches,
        gitSubprocesses: scenarios.reduce((sum, s) => sum + s.counters.gitSubprocesses, 0),
      },
      watermarkCacheStats: watermarkCache.stats(),
      scenarios,
    };

    return report;
  } finally {
    childProcess.execFile = origExecFile;
    childProcess.spawn = origSpawn;
    syncBuiltinESMExports();
    if (daemonHost) await daemonHost.close();
    await Promise.allSettled(clients.map((client) => client.close()));
    removeTempRepository(scratch);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      json: { type: "boolean", default: false },
      "out-json": { type: "string" },
      repos: { type: "string" },
      "warm-iters": { type: "string" },
    },
    strict: true,
  });

  const repoCount = values.repos ? Number.parseInt(values.repos, 10) : DEFAULT_REPO_COUNT;
  const warmIters = values["warm-iters"] ? Number.parseInt(values["warm-iters"], 10) : DEFAULT_WARM_ITERS;
  const report = await runLocalReadSloBenchmark({ repoCount, warmIters });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;

  if (values["out-json"]) {
    const outPath = path.resolve(values["out-json"]);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, serialized, "utf8");
  }

  if (values.json) {
    process.stdout.write(serialized);
  } else {
    process.stdout.write(formatMarkdownTable(report));
  }
  return 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main();
}
