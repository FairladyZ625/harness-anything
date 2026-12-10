// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  parseGitDiffPatch,
  readTaskDeliveryDiff,
  readTaskDeliveryDiffBasis,
} from "../src/daemon-host/task-delivery-diff-read.ts";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import {
  completeTaskDeliveryDiff,
  GitReadOverloaded,
  MAX_GIT_PROCESSES,
  MAX_QUEUED_GIT_READS,
} from "../src/daemon-host/task-delivery-diff-async.ts";
import { openRepoReadClient } from "../src/daemon-host/repo-read-pool.ts";
import { REPO_WRITER_PROTOCOL_VERSION, type RepoWriterRequestV1 } from "../src/daemon-host/repo-writer-protocol.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
}

test("parses delivery patches into file and line models", () => {
  const result = parseGitDiffPatch(
    [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " const before = true;",
      "-const removed = true;",
      "+const added = true;",
      "+const second = true;",
      "diff --git a/src/b.ts b/src/b.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/b.ts",
      "@@ -0,0 +1,1 @@",
      "+export const value = 1;",
      "",
    ].join("\n"),
  );
  assert.equal(result.truncated, false);
  assert.deepEqual(result.files, [
    {
      filePath: "src/a.ts",
      lines: [
        { kind: "context", oldLineNo: 1, newLineNo: 1, text: "const before = true;" },
        { kind: "remove", oldLineNo: 2, text: "const removed = true;" },
        { kind: "add", newLineNo: 2, text: "const added = true;" },
        { kind: "add", newLineNo: 3, text: "const second = true;" },
      ],
    },
    {
      filePath: "src/b.ts",
      lines: [{ kind: "add", newLineNo: 1, text: "export const value = 1;" }],
    },
  ]);
});

test("marks a patch as truncated at the explicit line budget", () => {
  const result = parseGitDiffPatch(["diff --git a/a.txt b/a.txt", "@@ -1,0 +1,2 @@", "+one", "+two"].join("\n"), 1);
  assert.equal(result.truncated, true);
  assert.equal(result.files[0]?.lines.length, 1);
});

test("reads the frozen delivery baseline through the daemon Git boundary", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-delivery-diff-read-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(path.join(root, "reviewed.txt"), "before\n");
  const baseline = commit(root, "baseline");
  writeFileSync(path.join(root, "reviewed.txt"), "before\nafter\n");
  const commitSha = commit(root, "delivery");
  const projection = {
    read: () => ({
      status: "ready",
      snapshot: {
        task: { taskId: "task-delivery", iteration: 0 },
        executions: [
          {
            schema: "execution/v1",
            executionId: "execution-delivery",
            taskId: "task-delivery",
            iteration: 0,
            submission: { commitSha },
            deliveryBaseline: { kind: "commit", commitSha: baseline },
          },
        ],
      },
      packagePath: "harness/tasks/task-delivery",
      watermark: 3,
      sourceRevision: 3,
    }),
  } as never;

  const result = readTaskDeliveryDiff(root, projection, "task-delivery");
  assert.deepEqual(result, {
    ok: true,
    status: "ready",
    taskId: "task-delivery",
    baseline,
    commitSha,
    files: [
      {
        filePath: "reviewed.txt",
        lines: [
          { kind: "context", oldLineNo: 1, newLineNo: 1, text: "before" },
          { kind: "add", newLineNo: 2, text: "after" },
        ],
      },
    ],
    truncated: false,
    watermark: 3,
    sourceRevision: 3,
  });
  const basis = readTaskDeliveryDiffBasis(root, projection, "task-delivery");
  assert.deepEqual(basis.files, []);
  assert.deepEqual(await completeTaskDeliveryDiff(root, basis), result);
});

test("async delivery diff accepts patches within the application byte budget", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-delivery-diff-budget-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(path.join(root, "large.txt"), "before\n");
  const baseline = commit(root, "baseline");
  writeFileSync(path.join(root, "large.txt"), `${"x".repeat(1_500_000)}\n`);
  const commitSha = commit(root, "large delivery"),
    projection = {
      read: () => ({
        status: "ready",
        snapshot: {
          task: { taskId: "task-large-delivery", iteration: 0 },
          executions: [
            {
              schema: "execution/v1",
              executionId: "execution-large-delivery",
              taskId: "task-large-delivery",
              iteration: 0,
              submission: { commitSha },
              deliveryBaseline: { kind: "commit", commitSha: baseline },
            },
          ],
        },
        packagePath: "harness/tasks/task-large-delivery",
        watermark: 3,
        sourceRevision: 3,
      }),
    } as never;

  const result = await completeTaskDeliveryDiff(
    root,
    readTaskDeliveryDiffBasis(root, projection, "task-large-delivery"),
  );
  assert.equal(result.files[0]?.lines.at(-1)?.text?.length, 1_500_000);
});

const sampleBasis = {
  ok: true as const,
  status: "ready" as const,
  taskId: "task-pool-test",
  baseline: "1".repeat(40),
  commitSha: "2".repeat(40),
  files: [],
  truncated: false,
  watermark: 1,
  sourceRevision: 1,
};

test("completeTaskDeliveryDiff enforces concurrency cap (4), queue overflow (64), and abort cleanup", async () => {
  let active = 0;
  let peakActive = 0;
  const blockers: Array<{ resolve: (value: string) => void; reject: (error: unknown) => void }> = [];
  const blockingRunner = (_rootDir: string, _args: readonly string[], signal?: AbortSignal) => {
    active++;
    peakActive = Math.max(peakActive, active);
    return new Promise<string>((resolve, reject) => {
      const entry = {
        resolve: (value: string) => {
          active--;
          resolve(value);
        },
        reject: (error: unknown) => {
          active--;
          reject(error);
        },
      };
      blockers.push(entry);
      if (signal) {
        if (signal.aborted) {
          entry.reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => entry.reject(signal.reason), { once: true });
      }
    });
  };

  // Fill all 4 active Git process slots.
  const activeControllers = Array.from({ length: MAX_GIT_PROCESSES }, () => new AbortController());
  const activePromises = activeControllers.map((controller) =>
    completeTaskDeliveryDiff("/unused", sampleBasis, controller.signal, blockingRunner),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(active, MAX_GIT_PROCESSES);
  assert.equal(peakActive, MAX_GIT_PROCESSES);

  // Fill all 64 queued slots.
  const queuedControllers = Array.from({ length: MAX_QUEUED_GIT_READS }, () => new AbortController());
  const queuedPromises = queuedControllers.map((controller) =>
    completeTaskDeliveryDiff("/unused", sampleBasis, controller.signal, blockingRunner),
  );
  assert.equal(active, MAX_GIT_PROCESSES, "queued reads must not exceed maxGitProcesses");

  // 65th queued read must fail fast with GitReadOverloaded (code: read_overloaded).
  await assert.rejects(
    completeTaskDeliveryDiff("/unused", sampleBasis, undefined, blockingRunner),
    (error: unknown) => error instanceof GitReadOverloaded && error.code === "read_overloaded",
  );

  // Aborting a queued read removes it from the queue and frees room for another queued read.
  const abortedReason = new Error("cancelled-while-queued");
  queuedControllers[0]!.abort(abortedReason);
  await assert.rejects(queuedPromises[0]!, (error: unknown) => error === abortedReason);

  const replacementController = new AbortController();
  const replacementPromise = completeTaskDeliveryDiff(
    "/unused",
    sampleBasis,
    replacementController.signal,
    blockingRunner,
  );

  // Abort all remaining queued reads and release active slots cleanly.
  for (let index = 1; index < queuedControllers.length; index++) {
    queuedControllers[index]!.abort(new Error("cleanup-queued"));
  }
  replacementController.abort(new Error("cleanup-replacement"));
  await Promise.allSettled([...queuedPromises.slice(1), replacementPromise]);

  // Abort one active slot and resolve the rest, verifying clean slot release.
  activeControllers[0]!.abort(new Error("abort-active"));
  for (let index = 1; index < blockers.length; index++) {
    blockers[index]!.resolve("");
  }
  const activeSettled = await Promise.allSettled(activePromises);
  assert.equal(activeSettled[0]!.status, "rejected");
  assert.equal(activeSettled[1]!.status, "fulfilled");
  assert.equal(active, 0, "all active Git slots must be released");
  assert.equal(peakActive, MAX_GIT_PROCESSES);
});

test("4 concurrent blocking Git diff calls do not starve repo.tasks.list (< 100ms)", async () => {
  const blockers: Array<() => void> = [];
  const slowGitRunner = () =>
    new Promise<string>((resolve) => {
      blockers.push(() => resolve(""));
    });

  // Occupy all 4 Git process slots concurrently.
  const slowDiffs = Array.from({ length: MAX_GIT_PROCESSES }, () =>
    completeTaskDeliveryDiff("/unused", sampleBasis, undefined, slowGitRunner),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(blockers.length, MAX_GIT_PROCESSES);

  // Run repo.tasks.list through the repo read pool while all 4 Git diff slots are blocked.
  const worker = new EventEmitter();
  Object.assign(worker, {
    ref() {},
    unref() {},
    postMessage(request: RepoWriterRequestV1) {
      queueMicrotask(() =>
        worker.emit("message", {
          requestId: request.requestId,
          outcome: "ok",
          value: { ok: true, tasks: [], watermark: 1 },
        }),
      );
    },
    async terminate() {
      return 0;
    },
  });
  const client = openRepoReadClient(
    { repoId: "non-starved-list" as never, rootDir: "/unused" as never, ownerId: "test" },
    () => {
      queueMicrotask(() =>
        worker.emit("message", {
          schema: "harness-repo-writer-status/v1",
          protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
          kind: "attach-progress",
        }),
      );
      return worker as unknown as Worker;
    },
  );
  try {
    const started = performance.now();
    const result = await client.request("read", ["repo.tasks.list", {}]);
    const elapsedMs = performance.now() - started;
    assert.deepEqual(result, { ok: true, tasks: [], watermark: 1 });
    assert.ok(
      elapsedMs < 100,
      `repo.tasks.list must not be starved by blocking Git diffs (took ${elapsedMs.toFixed(1)}ms)`,
    );
  } finally {
    blockers.forEach((release) => release());
    await Promise.all(slowDiffs);
    await client.close();
    worker.emit("exit", 0);
  }
});
