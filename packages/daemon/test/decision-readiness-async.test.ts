// harness-test-tier: fast
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import type { DecisionListFilters, DecisionProjectionRow } from "@harness-anything/kernel";
import {
  completeDecisionListReadiness,
  createDecisionReadinessCache,
  type AsyncDecisionReadinessGitRunner,
} from "../src/daemon-host/decision-readiness-async.ts";
import { createRepoCellApi, repoCellSynchronousRead } from "../src/daemon-host/repo-cell-api.ts";
import { dispatchRead } from "../src/daemon-host/repo-cell-command.ts";
import type { RepoCellApiContext } from "../src/daemon-host/repo-cell-types.ts";
import { openRepoReadClient } from "../src/daemon-host/repo-read-pool.ts";
import { REPO_WRITER_PROTOCOL_VERSION, type RepoWriterRequestV1 } from "../src/daemon-host/repo-writer-protocol.ts";
import type { DaemonDecisionListResult } from "../src/daemon-host/protocol/daemon-protocol-results.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function decisionRow(decisionId: string, overrides: Partial<DecisionProjectionRow> = {}): DecisionProjectionRow {
  return {
    decisionId,
    proposedAt: "2026-01-01T00:00:00.000Z",
    appliesTo: { modules: ["src/a.ts"], productLines: [] },
    title: "Probe",
    state: "in_effect",
    riskTier: "low",
    urgency: "low",
    body: null,
    reviews: [],
    ...overrides,
  } as unknown as DecisionProjectionRow;
}

test("repo.decisions.list synchronous reader path performs zero git subprocesses and returns no readiness", () => {
  const sourceText = readFileSync(new URL("../src/daemon-host/repo-cell-api.ts", import.meta.url), "utf8");
  assert.equal(
    sourceText.includes("makeGitReadinessSource"),
    false,
    "repo-cell-api must not import sync git readiness",
  );
  assert.equal(sourceText.includes("execFileSync"), false, "repo-cell-api must not call execFileSync");

  const api = createRepoCellApi({
    extracted: {},
    mode: "local",
    fleetRoster: null,
    input: { repoId: "sync-zero-git" },
    state: "attached",
    rootDir: "/nonexistent/path/that/would/fail/if/git/ran",
    settings: { readRepository: () => ({ decisionReviewRequirement: "all" }) },
    cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
    dispatchRead,
    projection: {
      listDecisions: (_filters: DecisionListFilters) => ({
        decisions: [decisionRow("dec_sync")],
        sourceRevision: 1,
      }),
      readCut: () => ({ sourceRevision: 1 }),
      readRuntimeDispatchesByDecisions: () => [],
    },
  } as unknown as RepoCellApiContext);

  const raw = api[repoCellSynchronousRead]("repo.decisions.list", { projection: "full" });
  assert.equal(raw instanceof Promise, false, "synchronous read handler must never return a Promise");
  assert.equal(raw.ok, true);
  assert.equal(raw.decisions.length, 1);
  assert.equal(
    (raw.decisions[0] as { readonly readiness?: unknown }).readiness,
    undefined,
    "worker read path must leave Git readiness enrichment to the async host",
  );
});

test("completeDecisionListReadiness caches by (repoId, headSha, scopeHash), invalidates on headSha change, and enforces LRU", async () => {
  const calls: Array<{ readonly args: readonly string[] }> = [];
  let headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const runGit: AsyncDecisionReadinessGitRunner = async (_rootDir, args) => {
    calls.push({ args });
    if (args[0] === "rev-parse") return { ok: true, stdout: headSha };
    if (args[0] === "ls-tree") return { ok: true, stdout: "src/a.ts\nsrc/b.ts\n" };
    if (args[0] === "log") return { ok: true, stdout: "" };
    if (args[0] === "grep") return { ok: true, stdout: "" };
    return { ok: false, stdout: "" };
  };
  const cache = createDecisionReadinessCache(2);
  const makeResult = (decisions: readonly DecisionProjectionRow[]): DaemonDecisionListResult => ({
    ok: true,
    projection: "full",
    decisions: decisions.map((row) => ({
      ...row,
      currentReviewContentDigest: null,
      acceptReviewReadiness: null,
      reviewDispatches: [],
    })),
    warnings: [],
  });

  // Summary and empty full lists perform 0 git calls.
  await completeDecisionListReadiness(
    "repo-a",
    "/unused",
    { ok: true, projection: "summary", decisions: [], warnings: [] },
    undefined,
    runGit,
    cache,
  );
  await completeDecisionListReadiness("repo-a", "/unused", makeResult([]), undefined, runGit, cache);
  assert.equal(calls.length, 0);

  // First full read runs rev-parse + ls-tree + log + grep.
  const base = makeResult([decisionRow("dec_1")]);
  const first = await completeDecisionListReadiness("repo-a", "/unused", base, undefined, runGit, cache);
  assert.equal(first.decisions[0]!.readiness?.basisCommitSha, headSha);
  assert.equal(first.decisions[0]!.readiness?.appliesToDrift.state, "clear");
  assert.equal(calls.length, 4);

  // Second identical read only checks rev-parse HEAD and reuses the exact cached readiness entry.
  calls.length = 0;
  const cached = await completeDecisionListReadiness("repo-a", "/unused", base, undefined, runGit, cache);
  assert.equal(calls.length, 1, "cache hit must only run rev-parse HEAD");
  assert.equal(calls[0]!.args[0], "rev-parse");
  assert.equal(cached.decisions[0]!.readiness, first.decisions[0]!.readiness);

  // Different repoId does not collide.
  calls.length = 0;
  await completeDecisionListReadiness("repo-b", "/unused", base, undefined, runGit, cache);
  assert.equal(calls.length, 4, "different repoId must miss cache");
  assert.equal(cache.size, 2);

  // Touch repo-a to promote it in LRU, then insert repo-c so repo-b is evicted.
  calls.length = 0;
  await completeDecisionListReadiness("repo-a", "/unused", base, undefined, runGit, cache);
  assert.equal(calls.length, 1);
  calls.length = 0;
  await completeDecisionListReadiness("repo-c", "/unused", base, undefined, runGit, cache);
  assert.equal(calls.length, 4);
  assert.equal(cache.size, 2, "LRU cache must stay bounded at maxEntries");

  // repo-a is still cached; repo-b was evicted.
  calls.length = 0;
  await completeDecisionListReadiness("repo-a", "/unused", base, undefined, runGit, cache);
  assert.equal(calls.length, 1, "recently used repo-a must stay in LRU cache");
  calls.length = 0;
  await completeDecisionListReadiness("repo-b", "/unused", base, undefined, runGit, cache);
  assert.equal(calls.length, 4, "evicted repo-b must recompute");

  // Changing headSha invalidates cache immediately.
  headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  calls.length = 0;
  const afterHeadChange = await completeDecisionListReadiness("repo-b", "/unused", base, undefined, runGit, cache);
  assert.equal(calls.length, 4, "new headSha must invalidate readiness cache");
  assert.equal(afterHeadChange.decisions[0]!.readiness?.basisCommitSha, headSha);
});

test("openRepoReadClient enriches worker repo.decisions.list replies asynchronously on the host", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-pool-readiness-"));
  t.after(() => removeTempRepository(rootDir));
  git(rootDir, "init", "-q", "-b", "main");
  git(rootDir, "config", "user.name", "Test");
  git(rootDir, "config", "user.email", "test@example.invalid");
  writeFileSync(path.join(rootDir, "tracked.txt"), "clean\n");
  git(rootDir, "add", "-A");
  git(rootDir, "commit", "-qm", "initial");
  const head = git(rootDir, "rev-parse", "HEAD");

  const worker = new EventEmitter() as EventEmitter & {
    ref: () => void;
    unref: () => void;
    postMessage: (message: RepoWriterRequestV1) => void;
    terminate: () => Promise<number>;
  };
  worker.ref = () => undefined;
  worker.unref = () => undefined;
  worker.postMessage = (message) => {
    queueMicrotask(() => {
      worker.emit("message", {
        requestId: message.requestId,
        outcome: "ok",
        value:
          message.method === "read"
            ? {
                ok: true,
                projection: "full",
                decisions: [
                  {
                    ...decisionRow("dec_pool", {
                      proposedAt: "2099-01-01T00:00:00.000Z",
                      appliesTo: { modules: ["tracked.txt"], productLines: [] },
                    }),
                    currentReviewContentDigest: null,
                    acceptReviewReadiness: null,
                    reviewDispatches: [],
                  },
                ],
                warnings: [],
              }
            : { ok: true },
      });
    });
  };
  worker.terminate = async () => 0;

  const client = openRepoReadClient({ repoId: "pool-decisions", rootDir, ownerId: "pool-test" }, () => {
    queueMicrotask(() => {
      worker.emit("message", {
        schema: "harness-repo-writer-status/v1",
        protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
        kind: "attach-progress",
      });
    });
    return worker as unknown as Worker;
  });
  try {
    const result = await client.request<DaemonDecisionListResult>("read", [
      "repo.decisions.list",
      { projection: "full" },
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.decisions.length, 1);
    assert.equal(result.decisions[0]!.readiness?.basisCommitSha, head);
    assert.equal(result.decisions[0]!.readiness?.appliesToDrift.state, "clear");
    assert.equal(result.decisions[0]!.readiness?.conflictMarker.state, "clear");
    const read = () =>
      client.request<DaemonDecisionListResult>("read", ["repo.decisions.list", { projection: "full" }]);
    const spy = t.mock.method(childProcess, "execFile");
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await read(), result);
      assert.equal(spy.mock.callCount(), 0, "a loose branch ref needs no warm Git process");
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
    git(rootDir, "commit", "--allow-empty", "-qm", "advance");
    const nextHead = git(rootDir, "rev-parse", "HEAD");
    assert.notEqual(nextHead, head);
    assert.equal((await read()).decisions[0]!.readiness?.basisCommitSha, nextHead);
    git(rootDir, "pack-refs", "--all");
    assert.equal((await read()).decisions[0]!.readiness?.basisCommitSha, nextHead);
    git(rootDir, "checkout", "-q", "--detach", head);
    assert.equal((await read()).decisions[0]!.readiness?.basisCommitSha, head);
  } finally {
    await client.close();
    worker.emit("exit", 0);
  }
});

function fullResult(modules: string[]): DaemonDecisionListResult {
  return {
    ok: true,
    projection: "full",
    warnings: [],
    decisions: [
      {
        ...decisionRow("dec_git", { appliesTo: { modules, productLines: [] } }),
        currentReviewContentDigest: null,
        acceptReviewReadiness: null,
        reviewDispatches: [],
      },
    ],
  };
}

test("Git termination and overflow degrade only the affected observation and are never cached", async () => {
  const result = fullResult(["src"]);
  for (const failure of [{ killed: true, signal: "SIGTERM" }, { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }]) {
    const cache = createDecisionReadinessCache();
    let fail = true;
    const run: AsyncDecisionReadinessGitRunner = async (_, [command]) => {
      if (command === "rev-parse") return { ok: true, stdout: "a".repeat(40) };
      if (command === "ls-tree") return { ok: true, stdout: "src/a.ts" };
      if (command === "log" && fail) throw Object.assign(new Error("Git failed"), failure);
      return { ok: true, stdout: "" };
    };
    const read = async () =>
      (await completeDecisionListReadiness("r", "/repo", result, undefined, run, cache)).decisions[0]!.readiness!;
    const failed = await read();
    assert.equal(failed.appliesToDrift.state, "unknown");
    assert.equal(failed.conflictMarker.state, "clear");
    fail = false;
    assert.equal((await read()).appliesToDrift.state, "clear");
  }
  const abort = Object.assign(new Error("cancel"), { name: "AbortError", code: "ABORT_ERR" });
  await assert.rejects(
    completeDecisionListReadiness("r", "/repo", result, undefined, async () => {
      throw abort;
    }),
    abort,
  );
});

test("readiness streams marker lines over 8 MiB and updates changed paths across commits", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-readiness-stream-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  const commit = () => {
    git(root, "add", "-A");
    git(root, "commit", "-qm", "change");
  };
  writeFileSync(path.join(root, "a"), "<<<<<<<" + "x".repeat(9 * 1024 * 1024) + "\n=======\n>>>>>>>\n");
  writeFileSync(path.join(root, "b"), "clean\n");
  commit();
  const result = fullResult(["a", "b"]);
  const cache = createDecisionReadinessCache();
  const read = (target = cache) => completeDecisionListReadiness("real", root, result, undefined, undefined, target);
  assert.equal((await read()).decisions[0]!.readiness!.conflictMarker.state, "conflict");
  writeFileSync(path.join(root, "a"), "clean\n");
  writeFileSync(path.join(root, "b"), "<<<<<<<\n=======\n>>>>>>>\n");
  commit();
  const calls = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  try {
    const next = await read();
    const args = calls.mock.calls.map((c) => c.arguments[1] as readonly string[]);
    assert.ok(args.some((a) => a[0] === "log" && a.some((part) => part.includes(".."))));
    assert.deepEqual(next.decisions[0]!.readiness!.conflictMarker.paths, ["b"]);
    assert.equal(JSON.stringify(next), JSON.stringify(await read(createDecisionReadinessCache())));
  } finally {
    calls.mock.restore();
    syncBuiltinESMExports();
  }
});
