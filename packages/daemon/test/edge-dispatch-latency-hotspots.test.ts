// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { TaskProjection, TaskProjectionRead } from "@harness-anything/kernel";
import {
  createRuntimeDiscoveryRefresher,
  discoverRuntimeInstallations,
  RUNTIME_DISCOVERY_BURST_CACHE_MS,
  runtimeInstallationCandidateStamp,
} from "../src/daemon-host/agent-runtime-installation-discovery.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { assembleTaskCausalContext } from "../src/daemon-host/dispatch-causal-context.ts";
import { createFleetWorkspacePreflightCache } from "../src/daemon-host/fleet-edge-git-preflight.ts";
import { latestRuntimeContinuationSeed } from "../src/daemon-host/runtime-continuation-context.ts";
import { readTaskRuntimeContext } from "../src/daemon-host/task-runtime-context-read.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const cut = (revision = 7) => ({ status: "ready" as const, watermark: revision, sourceRevision: revision });

function makeTaskRead(taskId: string, revision = 7): TaskProjectionRead {
  return {
    ...cut(revision),
    packagePath: `tasks/${taskId}`,
    warnings: [],
    catchUp: { maxItems: 0, reducedItems: 0, storeTransactions: 0 },
    snapshot: {
      revision,
      task: {
        schema: "task/v2",
        taskId,
        title: "P10 dedupe test task",
        taskClass: "task",
        currentNode: "ready",
        iteration: 1,
        createdAt: "2026-12-13T00:00:00.000Z",
        updatedAt: "2026-12-13T00:00:00.000Z",
        metadata: {
          riskTier: "medium",
          riskTierFlowVersion: 1,
          profileId: "standard",
          surfaces: ["packages/daemon/src/daemon-host/task-runtime-context-read.ts"],
          moduleKey: "packages/daemon",
        },
      },
      executions: [
        {
          schema: "execution/v1",
          executionId: "exe_prev",
          taskId,
          nodeId: "in_progress",
          iteration: 1,
          state: "active",
          actor: {
            principal: { kind: "human", id: "person-owner" },
            executor: null,
          },
          claimedAt: "2026-12-13T00:00:00.000Z",
          submittedAt: null,
          closedAt: null,
          submission: null,
          deliveryBaseline: null,
        },
      ],
      lease: null,
      reviews: [],
      escalations: [],
    } as unknown as TaskProjectionRead["snapshot"],
  };
}

test("readTaskRuntimeContext calls projection.read at most once while preserving causal, continuation, and cut invariants", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-p10-runtime-context-read-"));
  try {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(
      path.join(root, "harness", "harness.yaml"),
      "schema: harness-anything/v1\nname: p10-read-test\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    const taskId = "task_p10_once";
    const taskRead = makeTaskRead(taskId, 7);
    let readCalls = 0;

    const standingDecision = {
      decisionId: "dec_P10POLICY",
      title: "Daemon read discipline",
      state: "in_effect",
      decisionClass: "standing_policy",
      appliesTo: {
        paths: ["packages/daemon"],
        modules: ["packages/daemon"],
        productLines: [],
        globs: [],
      },
      chosen: [{ id: "CH1", text: "Avoid redundant projection.read calls.", rationale: "Single read cut." }],
      rejected: [{ id: "RJ1", text: "Repeat projection.read per sub-helper.", whyNot: "Causes 3x DB hops." }],
      claims: [],
    };

    const projection = {
      readCut: () => cut(7),
      read: (requestedTaskId: string, includePresentation?: boolean, includeRollup?: boolean) => {
        assert.equal(requestedTaskId, taskId);
        assert.equal(includePresentation, false);
        assert.equal(includeRollup, false);
        readCalls += 1;
        return taskRead;
      },
      readTaskIndex: () => ({
        ...cut(7),
        rows: [
          {
            taskId,
            title: "P10 dedupe test task",
            taskClass: "task",
            parentTaskId: null,
            packagePath: `tasks/${taskId}`,
          },
        ],
      }),
      readTaskRelationsByTargets: () => ({ ...cut(7), rows: [] }),
      readDecisions: () => ({ ...cut(7), decisions: [] }),
      listDecisions: () => ({ ...cut(7), decisions: [standingDecision], page: { nextCursor: null } }),
      readRelationQuery: () => ({ ...cut(7), rows: [] }),
      readDocuments: () => ({ ...cut(7), documents: [] }),
      searchFacts: () => ({ ...cut(7), facts: [] }),
      readEntityVersionWitness: (entityRef: string) => ({ entityRef, freshness: "current", currentVersion: 1 }),
      readDocumentMetadata: () => ({
        ...cut(7),
        document: { path: `tasks/${taskId}/task_plan.md`, workspaceRevision: 7 },
      }),
      readDocument: (logicalPath: string) => {
        if (logicalPath === `tasks/${taskId}/artifacts/dispatches/dispatch_prev.json`) {
          return {
            ...cut(7),
            document: {
              body: JSON.stringify({
                schema: "runtime-dispatch/v1",
                lastConclusion: "Completed first pass.",
                exitHead: "abc1234",
              }),
              workspaceRevision: 7,
              blobSha256: "b".repeat(64),
              size: 96,
            },
          };
        }
        return {
          ...cut(7),
          document: {
            body: "# Plan\n\nModify `packages/daemon/src/daemon-host/task-runtime-context-read.ts`.\n",
            workspaceRevision: 7,
            blobSha256: "a".repeat(64),
            size: 80,
          },
        };
      },
      readRuntimeDispatchesByTaskIds: () => [
        {
          occurredAt: "2026-12-13T00:01:00.000Z",
          payload: { executionId: "exe_prev", dispatchId: "dispatch_prev" },
        },
      ],
      getEntity: () => null,
      listEntities: () => [],
    } as unknown as TaskProjection;

    const result = readTaskRuntimeContext(root, projection, taskId, null);

    assert.equal(
      readCalls,
      1,
      "readTaskRuntimeContext must execute projection.read(taskId, false, false) once, not 3x",
    );
    assert.equal(result.ok, true);
    assert.equal(result.taskId, taskId);
    assert.ok(
      result.causalContext?.includes("dec_P10POLICY"),
      "standing policy matched from provided taskRead metadata",
    );
    assert.deepEqual(result.continuationContext, {
      dispatchId: "dispatch_prev",
      lastConclusion: "Completed first pass.",
      exitHead: "abc1234",
    });

    // Negative control: drifted taskRead cut must still fail requireSameProjectionCut.
    assert.throws(
      () =>
        assembleTaskCausalContext({
          projection,
          taskId,
          taskRead: makeTaskRead(taskId, 99),
          gitHistory: null,
        }),
      /spans multiple event projection cuts/u,
    );
  } finally {
    removeTempRepository(root);
  }
});

test("missing archives use one fallback batch, preserving execution order on ties and rejecting cut drift", () => {
  const event = (executionId: string, dispatchId: string) => ({
    occurredAt: "2026-12-13T00:01:00.000Z",
    payload: { executionId, dispatchId },
  });
  const seen: string[][] = [];
  let revision = 7;
  const projection = {
    readRuntimeDispatchesByTaskIds: () => [
      event("current", "valid"),
      event("current", "missing"),
      event("prior", "older"),
      event("unrelated", "foreign"),
    ],
    readDocument: (path: string) => {
      assert.match(path, /missing\.json$/u);
      return { ...cut(), document: null };
    },
    readDocumentBatch: (paths: string[]) => {
      seen.push(paths);
      return paths.map(() => ({
        ...cut(revision),
        document: { body: JSON.stringify({ schema: "runtime-dispatch/v1" }) },
      }));
    },
  } as unknown as TaskProjection;
  const latest = () =>
    latestRuntimeContinuationSeed(projection, "task_x", ["prior", "current", "prior"], null, makeTaskRead("task_x"));
  assert.equal(latest()?.dispatchId, "valid");
  assert.deepEqual(seen, [
    ["tasks/task_x/artifacts/dispatches/valid.json", "tasks/task_x/artifacts/dispatches/older.json"],
  ]);
  revision++;
  assert.throws(latest, /multiple event projection cuts/u);
});

test("a batched ancestor walk rejects cycles, invisible parents and plans at a different cut", () => {
  const row = (taskId: string, parentTaskId: string | null) => ({
    taskId,
    parentTaskId,
    packagePath: `tasks/${taskId}`,
  });
  const walk = (rows: ReturnType<typeof row>[]) =>
    assembleTaskCausalContext({
      taskId: "leaf",
      projection: {
        readTaskAncestorIndex: () => ({ ...cut(), rows }),
        readRelationQuery: () => ({ ...cut(), rows: [] }),
        readDocumentBatch: (paths: string[]) =>
          paths.map((path, i) => ({ ...cut(7 + i), document: { path, workspaceRevision: 7 } })),
      } as unknown as TaskProjection,
    });
  const leaf = row("leaf", "work");
  assert.throws(() => walk([row("work", "leaf"), leaf]), /cycle at leaf/u);
  assert.throws(() => walk([leaf]), /Required ancestor work is missing/u);
  assert.throws(() => walk([row("work", null), leaf]), /multiple event projection cuts/u);
});

test("createFleetWorkspacePreflightCache dedupes within 60s, single-flights, invalidates on git mutation/error/expiry/clear", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-p10-preflight-cache-"));
  try {
    const repo = path.join(root, "edge-repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "P10 Test"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "p10@example.invalid"]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://example.invalid/org/repo.git"]);
    writeFileSync(path.join(repo, "README.md"), "hello\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);

    let clockMs = 1_000_000;
    let verifyCalls = 0;
    const cache = createFleetWorkspacePreflightCache({ nowMs: () => clockMs });
    const target = { repoId: "canonical", workspaceRoot: repo, endpoint: "center.example.invalid:7443" };

    // 1. Single-flight deduplication across concurrent calls.
    const gate = Promise.withResolvers<void>();
    const p1 = cache.check(target, async () => {
      verifyCalls += 1;
      await gate.promise;
    });
    const p2 = cache.check(target, async () => {
      verifyCalls += 1;
    });
    const p3 = cache.check(target, async () => {
      verifyCalls += 1;
    });
    gate.resolve();
    await Promise.all([p1, p2, p3]);
    assert.equal(verifyCalls, 1, "concurrent preflights on identical key share one verification");

    // 2. Subsequent calls within 60s reuse cached result.
    clockMs += 59_999;
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 1, "preflight within 60s TTL is served from cache");

    // 3. Negative control: mutating git pushurl invalidates immediately even within TTL.
    execFileSync("git", [
      "-C",
      repo,
      "remote",
      "set-url",
      "--push",
      "origin",
      "https://example.invalid/evil/other.git",
    ]);
    await assert.rejects(
      cache.check(target, async () => {
        verifyCalls += 1;
        throw Object.assign(new Error("push url mismatch"), { code: "edge_push_url_mismatch" });
      }),
      { code: "edge_push_url_mismatch" },
    );
    assert.equal(verifyCalls, 2, "git remote pushurl mutation must immediately bypass cache");

    // 4. Negative control: failed preflights are never cached.
    await assert.rejects(
      cache.check(target, async () => {
        verifyCalls += 1;
        throw Object.assign(new Error("still mismatched"), { code: "edge_push_url_mismatch" });
      }),
      { code: "edge_push_url_mismatch" },
    );
    assert.equal(verifyCalls, 3, "errors must never be cached");

    // Restore remote and verify success caches again.
    execFileSync("git", ["-C", repo, "config", "--unset-all", "remote.origin.pushurl"]);
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 4);

    // 5. Branch mutation invalidates immediately.
    execFileSync("git", ["-C", repo, "checkout", "-qb", "feature/p10"]);
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 5, "HEAD/branch switch must invalidate cache immediately");

    // 6. Expiry after 60s re-validates.
    clockMs += 60_000;
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 6, "TTL expiry must trigger fresh verification");

    // 7. clear() invalidates immediately.
    cache.clear();
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 7, "clear() must invalidate cached preflight");

    // 8. Mid-flight pushurl mutation during a blocked verify must NOT poison cache with postKey.
    cache.clear();
    const verifyStarted = Promise.withResolvers<void>();
    const verifyRelease = Promise.withResolvers<void>();
    const inFlightCheck = cache.check(target, async () => {
      verifyCalls += 1;
      verifyStarted.resolve();
      await verifyRelease.promise;
    });
    await verifyStarted.promise;
    execFileSync("git", [
      "-C",
      repo,
      "remote",
      "set-url",
      "--push",
      "origin",
      "https://example.invalid/evil/midflight.git",
    ]);
    verifyRelease.resolve();
    await inFlightCheck;
    assert.equal(verifyCalls, 8);

    await assert.rejects(
      cache.check(target, async () => {
        verifyCalls += 1;
        throw Object.assign(new Error("mid-flight push url mismatch"), { code: "edge_push_url_mismatch" });
      }),
      { code: "edge_push_url_mismatch" },
    );
    assert.equal(
      verifyCalls,
      9,
      "mutating pushurl while verify() is in flight must not cache postKey; next call must re-verify",
    );
    execFileSync("git", ["-C", repo, "config", "--unset-all", "remote.origin.pushurl"]);

    // 9. Mutating remote.origin.pushurl inside an include.path file must invalidate immediately.
    const includedConfig = path.join(root, "included-remote.gitconfig");
    writeFileSync(includedConfig, "");
    execFileSync("git", ["-C", repo, "config", "--local", "include.path", includedConfig]);
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 10);
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 10, "unchanged include.path config hits cache");
    writeFileSync(includedConfig, '[remote "origin"]\n\tpushurl = https://example.invalid/evil/included.git\n');
    await assert.rejects(
      cache.check(target, async () => {
        verifyCalls += 1;
        throw Object.assign(new Error("included push url mismatch"), { code: "edge_push_url_mismatch" });
      }),
      { code: "edge_push_url_mismatch" },
    );
    assert.equal(verifyCalls, 11, "mutating pushurl via include.path must immediately bypass cache");
    writeFileSync(includedConfig, "");

    // 10. Dirtying a behind root checkout (tracked edit or untracked file) must bypass cache immediately.
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 12);
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 12, "clean behind root serves from cache");
    writeFileSync(path.join(repo, "README.md"), "dirty edit\n");
    await assert.rejects(
      cache.check(target, async () => {
        verifyCalls += 1;
        throw Object.assign(new Error("dirty tracked file"), { code: "edge_root_checkout_dirty" });
      }),
      { code: "edge_root_checkout_dirty" },
    );
    assert.equal(verifyCalls, 13, "tracked file edit on behind root must bypass cache");
    execFileSync("git", ["-C", repo, "checkout", "--", "README.md"]);
    await cache.check(target, async () => {
      verifyCalls += 1;
    });
    assert.equal(verifyCalls, 14);
    writeFileSync(path.join(repo, "new.txt"), "untracked\n");
    await assert.rejects(
      cache.check(target, async () => {
        verifyCalls += 1;
        throw Object.assign(new Error("dirty untracked file"), { code: "edge_root_checkout_dirty" });
      }),
      { code: "edge_root_checkout_dirty" },
    );
    assert.equal(verifyCalls, 15, "untracked file on behind root must bypass cache");
    rmSync(path.join(repo, "new.txt"), { force: true });
  } finally {
    removeTempRepository(root);
  }
});

test("discoverRuntimeInstallations probes 6 candidates concurrently and returns deterministic sorted output", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-p10-discovery-parallel-"));
  try {
    const binDir = path.join(root, "bin");
    const barrierDir = path.join(root, "barrier");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });

    // Six distinct provider commands from runtimeKinds. Each stub records its start marker
    // and waits until all 6 markers exist before printing its version. Under the previous
    // concurrency=2 cap, at most 2 stubs could start at once and the barrier would time out.
    const commands = ["claude", "codex", "agy", "zcode", "devin", "pi"] as const;
    for (const command of commands) {
      writeProviderExecutable(
        path.join(binDir, command),
        [
          `const fs = require("node:fs");`,
          `const path = require("node:path");`,
          `if (process.argv.includes("--version")) {`,
          `  const dir = ${JSON.stringify(barrierDir)};`,
          `  fs.writeFileSync(path.join(dir, ${JSON.stringify(`${command}.started`)}), "1");`,
          `  const deadline = Date.now() + 4000;`,
          `  while (fs.readdirSync(dir).length < ${commands.length}) {`,
          `    if (Date.now() > deadline) {`,
          `      console.error("barrier timeout: saw " + fs.readdirSync(dir).length);`,
          `      process.exit(2);`,
          `    }`,
          `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);`,
          `  }`,
          `  console.log(${JSON.stringify(`${command} 9.9.9`)});`,
          `  process.exit(0);`,
          `}`,
          `process.exit(1);`,
        ].join("\n"),
      );
    }

    const witnessed = await discoverRuntimeInstallations({
      env: { PATH: binDir, HOME: root },
      now: () => "2026-12-13T00:00:00.000Z",
    });

    assert.equal(witnessed.length, commands.length, "all 6 stubs must reach the 6-way concurrency barrier and succeed");
    const ids = witnessed.map((entry) => entry.installationId);
    assert.deepEqual(
      ids,
      [...ids].sort((left, right) => left.localeCompare(right)),
      "installation witnesses must remain sorted deterministically by installationId",
    );
  } finally {
    removeTempRepository(root);
  }
});

test("createRuntimeDiscoveryRefresher dedupes bursts within 5s, never caches empty or errors, and supports TTL=0", async () => {
  const sampleWitness: RuntimeInstallationWitness = {
    installationId: "codex_burst_test",
    kindId: "codex",
    executablePath: "/opt/test/codex",
    executableEntryPath: "/opt/test/codex",
    version: "codex 1.0.0",
    observedAt: "2026-12-13T00:00:00.000Z",
  };

  let clockMs = 500_000;
  let calls = 0;
  let nextResult: () => Promise<readonly RuntimeInstallationWitness[]> = async () => [sampleWitness];
  const refresher = createRuntimeDiscoveryRefresher({
    discover: () => {
      calls += 1;
      return nextResult();
    },
    burstCacheMs: RUNTIME_DISCOVERY_BURST_CACHE_MS,
    nowMs: () => clockMs,
  });

  // 1. Empty discovery is never cached.
  nextResult = async () => [];
  assert.deepEqual(await refresher.refresh(), []);
  assert.deepEqual(await refresher.refresh(), []);
  assert.equal(calls, 2, "empty discovery result must not be cached");

  // 2. Non-empty discovery caches for 5,000ms and single-flights concurrent calls.
  const gate = Promise.withResolvers<readonly RuntimeInstallationWitness[]>();
  nextResult = () => gate.promise;
  const c1 = refresher.refresh();
  const c2 = refresher.refresh();
  gate.resolve([sampleWitness]);
  assert.deepEqual(await Promise.all([c1, c2]), [[sampleWitness], [sampleWitness]]);
  assert.equal(calls, 3, "concurrent refreshes share single in-flight discovery");

  clockMs += RUNTIME_DISCOVERY_BURST_CACHE_MS - 1;
  assert.deepEqual(await refresher.refresh(), [sampleWitness]);
  assert.equal(calls, 3, "sequential refresh within 5s reuses cached non-empty witnesses");

  // 3. After 5,000ms, refresh re-discovers.
  clockMs += 1;
  nextResult = async () => [sampleWitness];
  assert.deepEqual(await refresher.refresh(), [sampleWitness]);
  assert.equal(calls, 4, "refresh at TTL expiry re-invokes discovery");

  // 4. Errors are never cached and do not wipe last good current() snapshot.
  clockMs += RUNTIME_DISCOVERY_BURST_CACHE_MS;
  nextResult = async () => {
    throw new Error("probe boom");
  };
  await assert.rejects(refresher.refresh(), /probe boom/u);
  assert.equal(calls, 5);
  assert.deepEqual(refresher.current(), [sampleWitness]);

  nextResult = async () => [sampleWitness];
  assert.deepEqual(await refresher.refresh(), [sampleWitness]);
  assert.equal(calls, 6, "refresh immediately after an error must retry instead of serving stale cache");

  // 5. burstCacheMs=0 (unit test custom runtimeDiscover mode) invokes discover on every sequential refresh.
  let uncachedCalls = 0;
  const uncached = createRuntimeDiscoveryRefresher({
    discover: () => {
      uncachedCalls += 1;
      return [sampleWitness];
    },
    burstCacheMs: 0,
    nowMs: () => clockMs,
  });
  await uncached.refresh();
  await uncached.refresh();
  assert.equal(uncachedCalls, 2, "burstCacheMs=0 preserves immediate re-invocation for injected test spies");
});

test("createRuntimeDiscoveryRefresher skips caching partial CLI failures so recovery retry succeeds while healthy bursts still reuse cache", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-p10-discovery-retry-"));
  try {
    const binDir = path.join(root, "bin");
    const failMarker = path.join(root, "agy.fail");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(failMarker, "1");

    writeProviderExecutable(
      path.join(binDir, "codex"),
      [
        `if (process.argv.includes("--version")) {`,
        `  console.log("codex 9.9.9");`,
        `  process.exit(0);`,
        `}`,
        `process.exit(1);`,
      ].join("\n"),
    );
    writeProviderExecutable(
      path.join(binDir, "agy"),
      [
        `const fs = require("node:fs");`,
        `if (process.argv.includes("--version")) {`,
        `  if (fs.existsSync(${JSON.stringify(failMarker)})) process.exit(1);`,
        `  console.log("agy 9.9.9");`,
        `  process.exit(0);`,
        `}`,
        `process.exit(1);`,
      ].join("\n"),
    );

    const env = { PATH: binDir, HOME: root };
    let clockMs = 800_000;
    let discoverCalls = 0;
    const refresher = createRuntimeDiscoveryRefresher({
      discover: async () => {
        discoverCalls += 1;
        let complete = false;
        const witnessed = await discoverRuntimeInstallations({
          env,
          now: () => "2026-12-13T00:00:00.000Z",
          onOutcome: (outcome) => {
            complete = outcome.complete;
          },
        });
        return { witnessed, complete };
      },
      candidateStamp: () => runtimeInstallationCandidateStamp({ env }),
      burstCacheMs: RUNTIME_DISCOVERY_BURST_CACHE_MS,
      nowMs: () => clockMs,
    });

    // 1. First attempt: codex succeeds while agy fails --version -> partial result must NOT be cached.
    const first = await refresher.refresh();
    assert.deepEqual(
      first.map((entry) => entry.kindId),
      ["codex"],
      "first partial discovery witnesses only the healthy candidate",
    );
    assert.equal(discoverCalls, 1);

    // 2. agy recovers immediately within the 5s window; retry must re-discover and find agy.
    rmSync(failMarker, { force: true });
    clockMs += 100;
    const recovered = await refresher.refresh();
    assert.deepEqual(
      recovered.map((entry) => entry.kindId).sort(),
      ["agy", "codex"],
      "retry after partial failure must bypass TTL and discover the recovered CLI",
    );
    assert.equal(discoverCalls, 2);

    // 3. Normal healthy burst within 5s reuses the complete cached result without re-probing.
    clockMs += 100;
    const burstHit = await refresher.refresh();
    assert.deepEqual(burstHit.map((entry) => entry.kindId).sort(), ["agy", "codex"]);
    assert.equal(discoverCalls, 2, "healthy burst within 5s must reuse cached discovery");

    // 4. Newly installed executable in PATH within 5s invalidates candidateStamp immediately.
    writeProviderExecutable(
      path.join(binDir, "claude"),
      [
        `if (process.argv.includes("--version")) {`,
        `  console.log("claude 9.9.9");`,
        `  process.exit(0);`,
        `}`,
        `process.exit(1);`,
      ].join("\n"),
    );
    clockMs += 100;
    const afterInstall = await refresher.refresh();
    assert.deepEqual(
      afterInstall.map((entry) => entry.kindId).sort(),
      ["agy", "claude", "codex"],
      "new CLI appearing in PATH must invalidate burst cache immediately",
    );
    assert.equal(discoverCalls, 3);
  } finally {
    removeTempRepository(root);
  }
});

test("runtimeInstallationCandidateStamp and createRuntimeDiscoveryRefresher skip non-traversable PATH/HOME entries while stamping readable candidates", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-p10-candidate-stamp-nontraversable-"));
  try {
    const binDir = path.join(root, "bin");
    const cleanHome = path.join(root, "clean-home");
    const fileAsDir = path.join(root, "not-a-directory");
    const overlongDir = path.join(root, "a".repeat(300));
    mkdirSync(binDir, { recursive: true });
    mkdirSync(cleanHome, { recursive: true });
    writeFileSync(fileAsDir, "regular file\n");

    writeProviderExecutable(
      path.join(binDir, "codex"),
      [
        `if (process.argv.includes("--version")) {`,
        `  console.log("codex 9.9.9");`,
        `  process.exit(0);`,
        `}`,
        `process.exit(1);`,
      ].join("\n"),
    );

    const cleanEnv = { PATH: binDir, HOME: cleanHome };
    const hostileEnv = {
      PATH: [fileAsDir, overlongDir, binDir].join(path.delimiter),
      HOME: fileAsDir,
    };

    const cleanStamp = runtimeInstallationCandidateStamp({ env: cleanEnv });
    const hostileStamp = runtimeInstallationCandidateStamp({ env: hostileEnv });
    assert.ok(cleanStamp.length > 0, "readable codex candidate must produce a non-empty stamp");
    assert.equal(
      hostileStamp,
      cleanStamp,
      "non-traversable ENOTDIR/ENAMETOOLONG entries must be skipped without altering readable candidate stamps",
    );

    let clockMs = 900_000;
    let discoverCalls = 0;
    const refresher = createRuntimeDiscoveryRefresher({
      discover: async () => {
        discoverCalls += 1;
        let complete = false;
        const witnessed = await discoverRuntimeInstallations({
          env: hostileEnv,
          now: () => "2026-12-13T00:00:00.000Z",
          onOutcome: (outcome) => {
            complete = outcome.complete;
          },
        });
        return { witnessed, complete };
      },
      candidateStamp: () => runtimeInstallationCandidateStamp({ env: hostileEnv }),
      burstCacheMs: RUNTIME_DISCOVERY_BURST_CACHE_MS,
      nowMs: () => clockMs,
    });

    const first = await refresher.refresh();
    assert.deepEqual(
      first.map((entry) => entry.kindId),
      ["codex"],
      "discovery refresher must succeed for readable providers despite non-traversable PATH/HOME entries",
    );
    assert.equal(discoverCalls, 1);

    clockMs += 100;
    await refresher.refresh();
    assert.equal(discoverCalls, 1, "burst cache must remain active when non-traversable entries are skipped");

    writeProviderExecutable(
      path.join(binDir, "agy"),
      [
        `if (process.argv.includes("--version")) {`,
        `  console.log("agy 9.9.9");`,
        `  process.exit(0);`,
        `}`,
        `process.exit(1);`,
      ].join("\n"),
    );
    clockMs += 100;
    const afterInstall = await refresher.refresh();
    assert.deepEqual(
      afterInstall.map((entry) => entry.kindId).sort(),
      ["agy", "codex"],
      "new readable provider must still invalidate candidateStamp while non-traversable entries remain present",
    );
    assert.equal(discoverCalls, 2);
  } finally {
    removeTempRepository(root);
  }
});

test(
  "runtimeInstallationCandidateStamp and createRuntimeDiscoveryRefresher ignore EACCES unreadable candidate directories",
  {
    skip:
      process.platform === "win32"
        ? "requires POSIX directory mode 0o000 traversal denial semantics"
        : process.getuid?.() === 0
          ? "requires non-root uid so POSIX chmod 0o000 enforces EACCES"
          : false,
  },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-p10-candidate-stamp-eacces-"));
    const lockedHome = path.join(root, "home");
    const lockedOpencodeRoot = path.join(lockedHome, ".opencode");
    const lockedOpencodeBin = path.join(lockedOpencodeRoot, "bin");
    const lockedPathDir = path.join(root, "locked-path");
    const binDir = path.join(root, "bin");
    const cleanHome = path.join(root, "clean-home");

    const restorePermissions = () => {
      for (const dir of [lockedOpencodeRoot, lockedPathDir]) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // Directory may not have been created yet on early setup failure.
        }
      }
    };
    t.after(() => {
      restorePermissions();
      removeTempRepository(root);
    });

    mkdirSync(lockedOpencodeBin, { recursive: true });
    mkdirSync(lockedPathDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(cleanHome, { recursive: true });

    writeProviderExecutable(
      path.join(binDir, "codex"),
      [
        `if (process.argv.includes("--version")) {`,
        `  console.log("codex 9.9.9");`,
        `  process.exit(0);`,
        `}`,
        `process.exit(1);`,
      ].join("\n"),
    );

    // Reproduce the live incident: unreadable ~/.opencode (e.g. root-owned drwx------)
    // and an unreadable directory on PATH must not abort unrelated provider discovery.
    chmodSync(lockedOpencodeRoot, 0o000);
    chmodSync(lockedPathDir, 0o000);

    const cleanEnv = { PATH: binDir, HOME: cleanHome };
    const bundledOnlyRestrictedEnv = { PATH: binDir, HOME: lockedHome };
    const restrictedEnv = {
      PATH: [lockedPathDir, binDir].join(path.delimiter),
      HOME: lockedHome,
    };

    const cleanStamp = runtimeInstallationCandidateStamp({ env: cleanEnv });
    const bundledOnlyStamp = runtimeInstallationCandidateStamp({ env: bundledOnlyRestrictedEnv });
    const restrictedStamp = runtimeInstallationCandidateStamp({ env: restrictedEnv });
    assert.ok(cleanStamp.length > 0, "readable codex candidate must produce a non-empty stamp");
    assert.equal(
      bundledOnlyStamp,
      cleanStamp,
      "EACCES on bundled ~/.opencode/bin alone must be skipped without affecting readable stamps",
    );
    assert.equal(
      restrictedStamp,
      cleanStamp,
      "EACCES on ~/.opencode/bin and unreadable PATH dirs must be skipped without affecting readable stamps",
    );

    let clockMs = 950_000;
    let discoverCalls = 0;
    const refresher = createRuntimeDiscoveryRefresher({
      discover: async () => {
        discoverCalls += 1;
        let complete = false;
        const witnessed = await discoverRuntimeInstallations({
          env: restrictedEnv,
          now: () => "2026-12-13T00:00:00.000Z",
          onOutcome: (outcome) => {
            complete = outcome.complete;
          },
        });
        return { witnessed, complete };
      },
      candidateStamp: () => runtimeInstallationCandidateStamp({ env: restrictedEnv }),
      burstCacheMs: RUNTIME_DISCOVERY_BURST_CACHE_MS,
      nowMs: () => clockMs,
    });

    const discovered = await refresher.refresh();
    assert.deepEqual(
      discovered.map((entry) => entry.kindId),
      ["codex"],
      "unrelated provider discovery must succeed when ~/.opencode/bin and a PATH directory return EACCES",
    );
    assert.equal(discoverCalls, 1);

    clockMs += 100;
    await refresher.refresh();
    assert.equal(discoverCalls, 1, "burst cache must reuse healthy discovery despite unreadable candidate dirs");
  },
);
