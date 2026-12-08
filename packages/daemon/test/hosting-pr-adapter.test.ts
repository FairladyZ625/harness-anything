// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  mergeTaskHostingPr,
  readTaskHostingPrStatus,
  rerunTaskHostingPrFailedChecks,
  updateTaskHostingPrBranch,
  type HostingPrAdapterContext,
} from "../src/daemon-host/hosting-pr-adapter.ts";

interface RecordedFetchCall {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

function withTemporaryGitRemote(remoteUrl: string): {
  readonly rootDir: string;
  readonly cleanup: () => void;
} {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-hosting-pr-adapter-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: rootDir, stdio: "ignore" });
  return {
    rootDir,
    cleanup: () => removeTempRepository(rootDir),
  };
}

async function withMockFetch(
  handler: (call: RecordedFetchCall) => { readonly status: number; readonly body: unknown },
  fn: (calls: readonly RecordedFetchCall[]) => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const calls: RecordedFetchCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const parsedBody =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    const call: RecordedFetchCall = { url, method, body: parsedBody };
    calls.push(call);
    const reply = handler(call);
    return new Response(reply.body === null ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const HEAD_SHA = "a".repeat(40);
const MERGE_SHA = "b".repeat(40);
const GITLAB_SHA = "c".repeat(40);
const GITLAB_MERGE_SHA = "d".repeat(40);

test("GitHub PR status, rerun-failed, update-branch, and merge-commit execution", async () => {
  const { rootDir, cleanup } = withTemporaryGitRemote("https://github.com/acme/widget.git");
  const context: HostingPrAdapterContext = {
    rootDir,
    repoId: "repo-gh",
    operatorEnvironment: { GH_TOKEN: "ghp_secret_fixture_value_999" },
  };
  const taskId = "task_1234567890abcdef";
  try {
    let checkRunFailed = true;
    await withMockFetch(
      ({ url, method, body }) => {
        if (url.includes(`/pulls?state=open&head=acme%3A${taskId}`) && method === "GET") {
          return { status: 200, body: [{ number: 42, head: { ref: taskId } }] };
        }
        if (url.includes(`/pulls?state=all&head=acme%3A${taskId}`) && method === "GET") {
          return { status: 200, body: [{ number: 42, head: { ref: taskId } }] };
        }
        if (url.endsWith("/pulls/42") && method === "GET") {
          return {
            status: 200,
            body: {
              number: 42,
              state: "open",
              draft: false,
              html_url: "https://github.com/acme/widget/pull/42",
              merged: false,
              mergeable: !checkRunFailed,
              mergeable_state: checkRunFailed ? "blocked" : "clean",
              merge_commit_sha: null,
              base: { ref: "main", repo: { full_name: "acme/widget" } },
              head: { ref: taskId, sha: HEAD_SHA, repo: { full_name: "acme/widget" } },
            },
          };
        }
        if (url.includes(`/commits/${HEAD_SHA}/check-runs`) && method === "GET") {
          return {
            status: 200,
            body: {
              check_runs: [
                { name: "unit", status: "completed", conclusion: "success" },
                {
                  name: "lint",
                  status: "completed",
                  conclusion: checkRunFailed ? "failure" : "success",
                },
              ],
            },
          };
        }
        if (url.endsWith(`/commits/${HEAD_SHA}/status`) && method === "GET") {
          return { status: 200, body: { statuses: [] } };
        }
        if (url.includes("/actions/runs?head_sha=") && method === "GET") {
          return {
            status: 200,
            body: {
              workflow_runs: [
                { id: 901, name: "CI", head_sha: HEAD_SHA, status: "completed", conclusion: "failure" },
                { id: 902, name: "Docs", head_sha: HEAD_SHA, status: "completed", conclusion: "success" },
              ],
            },
          };
        }
        if (url.endsWith("/actions/runs/901/rerun-failed-jobs") && method === "POST") {
          return { status: 201, body: {} };
        }
        if (url.endsWith("/pulls/42/update-branch") && method === "PUT") {
          assert.deepEqual(body, { expected_head_sha: HEAD_SHA });
          return { status: 202, body: { message: "Updating pull request branch." } };
        }
        if (url.endsWith("/pulls/42/merge") && method === "PUT") {
          assert.equal(body?.merge_method, "merge");
          assert.equal(body?.sha, HEAD_SHA);
          assert.equal("squash" in (body ?? {}), false);
          return { status: 200, body: { merged: true, sha: MERGE_SHA } };
        }
        throw new Error(`Unexpected GitHub request: ${method} ${url}`);
      },
      async (calls) => {
        const failedStatus = await readTaskHostingPrStatus(context, taskId);
        assert.equal(failedStatus.provider, "github");
        assert.equal(failedStatus.state, "OPEN");
        assert.equal(failedStatus.mergeability, "BLOCKED");
        assert.deepEqual(failedStatus.checks, {
          total: 2,
          passed: 1,
          failed: 1,
          pending: 0,
          failedNames: ["lint"],
          pendingNames: [],
        });

        await assert.rejects(
          () =>
            mergeTaskHostingPr(context, taskId, { mergeStrategy: "squash" } as unknown as { expectedHeadSha?: string }),
          /pr_merge_method_forbidden|forbidden by dec_mras7lmq/u,
        );
        await assert.rejects(
          () =>
            mergeTaskHostingPr(context, taskId, { mergeStrategy: "rebase" } as unknown as { expectedHeadSha?: string }),
          /pr_merge_method_forbidden|forbidden by dec_mras7lmq/u,
        );
        await assert.rejects(() => mergeTaskHostingPr(context, taskId), /failed check\(s\): lint/u);

        const rerun = await rerunTaskHostingPrFailedChecks(context, taskId);
        assert.equal(rerun.rerunCount, 1);
        assert.deepEqual(rerun.rerunIds, [901]);
        assert.deepEqual(rerun.rerunNames, ["CI"]);

        const updated = await updateTaskHostingPrBranch(context, taskId);
        assert.equal(updated.updated, true);

        checkRunFailed = false;
        const merged = await mergeTaskHostingPr(context, taskId, {
          expectedHeadSha: HEAD_SHA,
        });
        assert.equal(merged.mergeMethod, "merge-commit");
        assert.equal(merged.mergeCommitSha, MERGE_SHA);
        assert.equal(merged.alreadyMerged, false);
        assert.ok(
          calls.some((call) => call.method === "POST" && call.url.endsWith("/actions/runs/901/rerun-failed-jobs")),
        );
        assert.ok(calls.some((call) => call.method === "PUT" && call.url.endsWith("/pulls/42/update-branch")));
        assert.ok(calls.some((call) => call.method === "PUT" && call.url.endsWith("/pulls/42/merge")));
      },
    );
  } finally {
    cleanup();
  }
});

test("GitHub merge refuses draft, cross-repo fork, pending checks, and mismatch head", async () => {
  const { rootDir, cleanup } = withTemporaryGitRemote("https://github.com/acme/widget.git");
  const context: HostingPrAdapterContext = {
    rootDir,
    repoId: "repo-gh-neg",
    operatorEnvironment: { GH_TOKEN: "ghp_secret_fixture_value_999" },
  };
  const taskId = "task_neg";
  try {
    let scenario: "draft" | "fork" | "pending" | "behind" | "merged" = "draft";
    await withMockFetch(
      ({ url, method }) => {
        if (url.includes("/pulls?state=open")) {
          return { status: 200, body: scenario === "merged" ? [] : [{ number: 77, head: { ref: taskId } }] };
        }
        if (url.includes("/pulls?state=all")) {
          return { status: 200, body: [{ number: 77, head: { ref: taskId } }] };
        }
        if (url.endsWith("/pulls/77") && method === "GET") {
          return {
            status: 200,
            body: {
              number: 77,
              state: scenario === "merged" ? "closed" : "open",
              draft: scenario === "draft",
              html_url: "https://github.com/acme/widget/pull/77",
              merged: scenario === "merged",
              merged_at: scenario === "merged" ? "2026-12-08T00:00:00Z" : null,
              mergeable: scenario === "merged" ? null : scenario === "behind" ? false : true,
              mergeable_state: scenario === "behind" ? "behind" : "clean",
              merge_commit_sha: scenario === "merged" ? MERGE_SHA : null,
              base: { ref: "main", repo: { full_name: "acme/widget" } },
              head: {
                ref: taskId,
                sha: HEAD_SHA,
                repo: { full_name: scenario === "fork" ? "stranger/widget" : "acme/widget" },
              },
            },
          };
        }
        if (url.includes(`/commits/${HEAD_SHA}/check-runs`)) {
          return {
            status: 200,
            body: {
              check_runs: [
                {
                  name: "e2e",
                  status: scenario === "pending" ? "in_progress" : "completed",
                  conclusion: scenario === "pending" ? null : "success",
                },
              ],
            },
          };
        }
        if (url.endsWith(`/commits/${HEAD_SHA}/status`)) {
          return { status: 200, body: { statuses: [] } };
        }
        if (url.endsWith("/pulls/77/update-branch") && method === "PUT") {
          return { status: 422, body: { message: "merge conflict in package.json" } };
        }
        throw new Error(`Unexpected GitHub negative call: ${method} ${url}`);
      },
      async () => {
        await assert.rejects(() => mergeTaskHostingPr(context, taskId), /draft/u);
        scenario = "fork";
        await assert.rejects(() => mergeTaskHostingPr(context, taskId), /fork/u);
        scenario = "pending";
        await assert.rejects(() => mergeTaskHostingPr(context, taskId), /pending check/u);
        scenario = "behind";
        await assert.rejects(() => mergeTaskHostingPr(context, taskId), /not mergeable/u);
        await assert.rejects(() => updateTaskHostingPrBranch(context, taskId), /pr_update_conflict|merge conflict/u);
        scenario = "merged";
        await assert.rejects(
          () => mergeTaskHostingPr(context, taskId, { expectedHeadSha: MERGE_SHA }),
          /does not match verified cut/u,
        );
        const alreadyMerged = await mergeTaskHostingPr(context, taskId, { expectedHeadSha: HEAD_SHA });
        assert.equal(alreadyMerged.alreadyMerged, true);
        assert.equal(alreadyMerged.mergeCommitSha, MERGE_SHA);
      },
    );
  } finally {
    cleanup();
  }
});

test("GitLab MR status, retry failed jobs, rebase branch, and merge-commit without squash", async () => {
  const { rootDir, cleanup } = withTemporaryGitRemote("https://gitlab.com/acme/sub/widget.git");
  const context: HostingPrAdapterContext = {
    rootDir,
    repoId: "repo-gl",
    runtimeInstances: () => [{ instanceId: "gl-pub", enabled: true, hostingCredentialState: "configured" }],
    prepareDaemonGitEnvironment: async () => ({ GITLAB_TOKEN: "glpat_secret_fixture_value_999" }),
  };
  const taskId = "task_gl_1";
  try {
    let failedJob = true;
    await withMockFetch(
      ({ url, method, body }) => {
        if (
          (url.includes(`/merge_requests?state=opened&source_branch=${taskId}`) ||
            url.includes(`/merge_requests?state=all&source_branch=${taskId}`)) &&
          method === "GET"
        ) {
          return { status: 200, body: [{ iid: 19, source_branch: taskId }] };
        }
        if (url.endsWith("/merge_requests/19") && method === "GET") {
          return {
            status: 200,
            body: {
              iid: 19,
              state: "opened",
              draft: false,
              web_url: "https://gitlab.com/acme/sub/widget/-/merge_requests/19",
              target_branch: "main",
              source_branch: taskId,
              sha: GITLAB_SHA,
              source_project_id: 100,
              target_project_id: 100,
              detailed_merge_status: failedJob ? "ci_still_running" : "mergeable",
              merge_status: failedJob ? "cannot_be_merged" : "can_be_merged",
              has_conflicts: false,
            },
          };
        }
        if (url.endsWith("/merge_requests/19/pipelines?per_page=5") && method === "GET") {
          return { status: 200, body: [{ id: 505, status: failedJob ? "failed" : "success" }] };
        }
        if (url.endsWith("/pipelines/505/jobs?per_page=100") && method === "GET") {
          return {
            status: 200,
            body: [
              { id: 1, name: "test", status: "success", allow_failure: false },
              { id: 2, name: "optional-bench", status: "failed", allow_failure: true },
              { id: 3, name: "integration", status: failedJob ? "failed" : "success", allow_failure: false },
            ],
          };
        }
        if (url.endsWith("/jobs/3/retry") && method === "POST") {
          return { status: 201, body: { id: 4 } };
        }
        if (url.endsWith("/merge_requests/19/rebase") && method === "PUT") {
          assert.deepEqual(body, { skip_ci: false });
          return { status: 202, body: { rebase_in_progress: true } };
        }
        if (url.endsWith("/merge_requests/19/merge") && method === "PUT") {
          assert.deepEqual(body, { sha: GITLAB_SHA, squash: false });
          return { status: 200, body: { iid: 19, merge_commit_sha: GITLAB_MERGE_SHA } };
        }
        throw new Error(`Unexpected GitLab request: ${method} ${url}`);
      },
      async () => {
        const status = await readTaskHostingPrStatus(context, taskId);
        assert.equal(status.provider, "gitlab");
        assert.equal(status.checks.passed, 2);
        assert.equal(status.checks.failed, 1);
        assert.deepEqual(status.checks.failedNames, ["integration"]);

        const rerun = await rerunTaskHostingPrFailedChecks(context, taskId);
        assert.equal(rerun.rerunCount, 1);
        assert.deepEqual(rerun.rerunIds, [3]);

        const rebased = await updateTaskHostingPrBranch(context, taskId);
        assert.equal(rebased.updated, true);

        failedJob = false;
        const merged = await mergeTaskHostingPr(context, taskId, {
          expectedHeadSha: GITLAB_SHA,
        });
        assert.equal(merged.mergeMethod, "merge-commit");
        assert.equal(merged.mergeCommitSha, GITLAB_MERGE_SHA);
      },
    );
  } finally {
    cleanup();
  }
});
