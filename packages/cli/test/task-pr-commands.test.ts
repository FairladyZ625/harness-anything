// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";

test("CLI routes task pr status, rerun-failed, update-branch, and task land while rejecting squash/rebase flags", () => {
  const cwd = process.cwd();

  const status = parseThinCommand(["--repo", "repo-1", "task", "pr", "status", "task_123"], cwd);
  assert.equal(status.ok, true);
  if (status.ok) {
    assert.equal(status.command.method, "repo.task.read");
    assert.deepEqual(status.command.action, { kind: "task-pr-status", taskId: "task_123" });
  }

  const rerun = parseThinCommand(["--repo", "repo-1", "task", "pr", "rerun-failed", "task_123"], cwd);
  assert.equal(rerun.ok, true);
  if (rerun.ok) {
    assert.equal(rerun.command.method, "repo.task.run");
    assert.deepEqual(rerun.command.action, { kind: "task-pr-rerun-failed", taskId: "task_123" });
  }

  const update = parseThinCommand(["--repo", "repo-1", "task", "pr", "update-branch", "task_123"], cwd);
  assert.equal(update.ok, true);
  if (update.ok) {
    assert.equal(update.command.method, "repo.task.run");
    assert.deepEqual(update.command.action, { kind: "task-pr-update-branch", taskId: "task_123" });
  }

  const land = parseThinCommand(
    ["--repo", "repo-1", "task", "land", "task_123", "--execution-id", "exe_1", "--rationale", "Owner verified"],
    cwd,
  );
  assert.equal(land.ok, true);
  if (land.ok) {
    assert.equal(land.command.method, "repo.task.run");
    assert.deepEqual(land.command.action, {
      kind: "task-land",
      taskId: "task_123",
      executionId: "exe_1",
      rationale: "Owner verified",
    });
  }

  const squashRejected = parseThinCommand(["--repo", "repo-1", "task", "land", "task_123", "--squash"], cwd);
  assert.equal(squashRejected.ok, false);
  const missingTaskRejected = parseThinCommand(["--repo", "repo-1", "task", "pr", "status"], cwd);
  assert.equal(missingTaskRejected.ok, false);
});

test("receipt renderer formats task-pr-status with mergeability, branch, checks, and URL", () => {
  const rendered = renderCliReceipt({
    ok: true,
    command: "task-pr-status",
    outcome: "applied",
    evidence: JSON.stringify({
      provider: "github",
      number: 42,
      state: "OPEN",
      mergeability: "BLOCKED",
      headBranch: "ha/task_123",
      baseBranch: "main",
      headSha: "a".repeat(40),
      url: "https://github.com/acme/widget/pull/42",
      checks: {
        total: 3,
        passed: 1,
        failed: 1,
        pending: 1,
        failedNames: ["lint"],
        pendingNames: ["e2e"],
      },
    }),
  });
  assert.equal(rendered.stream, "stdout");
  assert.match(rendered.text, /PR #42 \(github\): OPEN; mergeability=BLOCKED/u);
  assert.match(rendered.text, /checks: 1\/3 passed, 1 failed, 1 pending/u);
  assert.match(rendered.text, /failed checks: lint/u);
  assert.match(rendered.text, /pending checks: e2e/u);
  assert.match(rendered.text, /https:\/\/github\.com\/acme\/widget\/pull\/42/u);
});
