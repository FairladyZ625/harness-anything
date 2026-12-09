// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { policyTestCenter, provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { fixtureFence, settleSettingsEvent } from "./repo-settings.fixture.ts";
import { executionId, fixture, owner, taskId } from "./task-completion-review.fixture.ts";
import { acquireWorkspaceLock } from "../src/daemon-host/repo-cell-lock.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";

async function openInProcessHostingCell(input: Parameters<typeof openRepoWriterCell>[0]) {
  provisionPolicyTestRepository(input.repoId);
  const fence = fixtureFence(input.repoId, input.rootDir, path.join(input.rootDir, ".harness", "writer-epochs"));
  await settleSettingsEvent({
    ...input,
    writerEpochFence: fence,
    runtimeInstances: input.runtimeInstances?.(),
  });
  return openRepoWriterCell(
    { authorizationCenter: policyTestCenter, ...input, defaultWriterEpochFence: fence },
    await acquireWorkspaceLock(input.rootDir),
  );
}

interface RecordedFetch {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

async function withMockFetch(
  handler: (call: RecordedFetch) => {
    readonly status: number;
    readonly body: unknown;
    readonly headers?: Record<string, string>;
  },
  fn: (calls: readonly RecordedFetch[]) => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const calls: RecordedFetch[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith("https://api.github.com/") && !url.startsWith("https://gitlab.com/")) {
      return originalFetch(input, init);
    }
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    const call: RecordedFetch = { url, method, body };
    calls.push(call);
    const reply = handler(call);
    return new Response(reply.body === null ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json", ...(reply.headers ?? {}) },
    });
  }) as typeof fetch;
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function createBareOriginRemote(sourceRoot: string): {
  readonly bareDir: string;
  readonly bareUrl: string;
  readonly cleanup: () => void;
} {
  const bareDir = mkdtempSync(path.join(tmpdir(), "ha-pr-land-origin-"));
  execFileSync("git", ["clone", "--bare", sourceRoot, bareDir], { stdio: "ignore" });
  return {
    bareDir,
    bareUrl: pathToFileURL(bareDir).href,
    cleanup: () => removeTempRepository(bareDir),
  };
}

function createRemoteMergeCommit(bareDir: string, headSha: string, targetBranch = "main"): string {
  const cloneDir = mkdtempSync(path.join(tmpdir(), "ha-pr-land-merge-"));
  try {
    execFileSync("git", ["clone", bareDir, cloneDir], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneDir, "config", "user.name", "Merge Bot"], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneDir, "config", "user.email", "merge-bot@example.com"], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneDir, "checkout", targetBranch], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneDir, "fetch", bareDir, headSha], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneDir, "merge", "--no-ff", "-m", "Merge PR commit", headSha], {
      stdio: "ignore",
    });
    const mergeSha = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", cloneDir, "push", bareDir, targetBranch], { stdio: "ignore" });
    return mergeSha;
  } finally {
    removeTempRepository(cloneDir);
  }
}

test("task-pr-status, rerun-failed, update-branch, and guarded task-land complete end-to-end (GitHub)", async () => {
  const originUrl = "https://github.com/acme/widget.git";
  let bareDir = "";
  const hostingCredentials = {
    GH_TOKEN: "ghp_integration_secret_123",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_KEY_0: "",
    GIT_CONFIG_VALUE_0: "",
  };

  const f = await fixture(false, true, false, false, false, {
    autoSubmit: false,
    guiDelivery: true,
    submitCommit: true,
    create: { presetId: "standard-task" },
    openCell: (input) =>
      openInProcessHostingCell({
        ...input,
        runtimeInstances: () =>
          (input.runtimeInstances?.() ?? []).map((row) => ({
            ...row,
            hostingCredentialState: "configured" as const,
          })) as unknown as NonNullable<ReturnType<NonNullable<typeof input.runtimeInstances>>>,
        prepareDaemonGitEnvironment: async () => ({ ...hostingCredentials }),
      }),
  });
  let cleanupBare: (() => void) | null = null;
  try {
    await f.install();
    const submitted = await f.submit();
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));

    const shownBefore = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence)) as {
      readonly executions: readonly {
        readonly executionId: string;
        readonly submission?: { readonly commitSha?: string | null };
      }[];
      readonly runtimeDispatches?: readonly { readonly runtimeSessionId: string; readonly dispatchId: string }[];
    };
    const frozenSha = shownBefore.executions.find((entry) => entry.executionId === executionId)?.submission?.commitSha;
    assert.ok(frozenSha && /^[0-9a-f]{40}$/u.test(frozenSha), `expected frozen commitSha, got ${String(frozenSha)}`);

    const bare = createBareOriginRemote(f.root);
    bareDir = bare.bareDir;
    cleanupBare = bare.cleanup;
    hostingCredentials.GIT_CONFIG_COUNT = "1";
    hostingCredentials.GIT_CONFIG_KEY_0 = `url.${bare.bareUrl}.insteadOf`;
    hostingCredentials.GIT_CONFIG_VALUE_0 = originUrl;
    execFileSync("git", ["-C", f.root, "remote", "add", "origin", originUrl], { stdio: "ignore" });
    execFileSync("git", ["-C", bareDir, "update-ref", `refs/heads/${taskId}`, frozenSha], { stdio: "ignore" });

    let checksFailed = true;
    let mergeSha: string | null = null;

    await withMockFetch(
      ({ url, method, body }) => {
        if (
          (url.includes(`/pulls?state=open&head=acme%3A${taskId}`) ||
            url.includes(`/pulls?state=all&head=acme%3A${taskId}`)) &&
          method === "GET"
        ) {
          return { status: 200, body: [{ number: 12, head: { ref: taskId } }] };
        }
        if (url.endsWith("/pulls/12") && method === "GET") {
          return {
            status: 200,
            body: {
              number: 12,
              state: mergeSha ? "closed" : "open",
              draft: false,
              html_url: "https://github.com/acme/widget/pull/12",
              merged: mergeSha !== null,
              merged_at: mergeSha ? "2026-12-08T00:00:00Z" : null,
              mergeable: checksFailed ? false : true,
              mergeable_state: checksFailed ? "blocked" : "clean",
              merge_commit_sha: mergeSha,
              base: { ref: "main", repo: { full_name: "acme/widget" } },
              head: { ref: taskId, sha: frozenSha, repo: { full_name: "acme/widget" } },
            },
          };
        }
        if (url.includes(`/commits/${frozenSha}/check-runs`) && method === "GET") {
          return {
            status: 200,
            body: {
              check_runs: [
                { name: "unit", status: "completed", conclusion: "success" },
                { name: "static", status: "completed", conclusion: checksFailed ? "failure" : "success" },
              ],
            },
          };
        }
        if (url.endsWith(`/commits/${frozenSha}/status`) && method === "GET") {
          return { status: 200, body: { statuses: [] } };
        }
        if (url.includes("/actions/runs?head_sha=") && method === "GET") {
          return {
            status: 200,
            body: {
              workflow_runs: [
                { id: 88, name: "Static Gates", head_sha: frozenSha, status: "completed", conclusion: "failure" },
              ],
            },
          };
        }
        if (url.endsWith("/actions/runs/88/rerun-failed-jobs") && method === "POST") {
          return { status: 201, body: {} };
        }
        if (url.endsWith("/pulls/12/update-branch") && method === "PUT") {
          assert.deepEqual(body, { expected_head_sha: frozenSha });
          return { status: 202, body: { message: "Updating pull request branch." } };
        }
        if (url.endsWith("/pulls/12/merge") && method === "PUT") {
          assert.equal(body?.merge_method, "merge");
          assert.equal(body?.sha, frozenSha);
          mergeSha = createRemoteMergeCommit(bareDir, frozenSha, "main");
          return { status: 200, body: { merged: true, sha: mergeSha } };
        }
        throw new Error(`Unexpected GitHub call: ${method} ${url}`);
      },
      async (calls) => {
        // Negative control 1: unapproved review refuses task-land before merging.
        const unapproved = await f.run({ kind: "task-land", taskId });
        assert.equal(unapproved.outcome, "op_rejected", JSON.stringify(unapproved));
        assert.match(
          `${String(unapproved.code ?? "")} ${String(unapproved.rejectionExplanation ?? "")}`,
          /review_not_approved|approved independent review|review_pending|active/u,
        );
        assert.equal(
          calls.some((call) => call.url.endsWith("/merge")),
          false,
        );

        // Settle the automatic dispatched review as approved.
        await f.waitForLaunches(1);
        const dispatch = f
          .events()
          .find((event) => event.type === "runtime_dispatch_requested" && event.payload.executionId === executionId);
        assert.ok(dispatch?.type === "runtime_dispatch_requested");
        await f.reviewDispatchedArtifacts(
          dispatch.payload.runtimeSessionId,
          dispatch.payload.dispatchId,
          executionId,
          "approved",
        );
        await f.settleReview(dispatch.payload.dispatchId, dispatch.payload.runtimeSessionId, "Approved review.");

        // PR status reflects failed check.
        const statusReceipt = await f.run({ kind: "task-pr-status", taskId });
        assert.equal(statusReceipt.outcome, "applied", JSON.stringify(statusReceipt));
        const statusEvidence = JSON.parse(String(statusReceipt.evidence)) as {
          readonly state: string;
          readonly checks: { readonly failed: number; readonly failedNames: readonly string[] };
        };
        assert.equal(statusEvidence.state, "OPEN");
        assert.equal(statusEvidence.checks.failed, 1);
        assert.deepEqual(statusEvidence.checks.failedNames, ["static"]);

        // Negative control 2: failed checks refuse task-land even when review is approved.
        const failedChecksLand = await f.run({ kind: "task-land", taskId });
        assert.equal(failedChecksLand.outcome, "op_rejected", JSON.stringify(failedChecksLand));
        assert.match(
          `${String(failedChecksLand.code ?? "")} ${String(failedChecksLand.rejectionExplanation ?? "")}`,
          /pr_checks_failed|failed check/u,
        );
        assert.equal(
          calls.some((call) => call.url.endsWith("/merge")),
          false,
        );

        // Negative control 3: mergeMethod/squash is rejected unconditionally.
        const squashRejected = await f.run({
          kind: "task-land",
          taskId,
          mergeMethod: "squash",
        } as unknown as Parameters<typeof f.run>[0]);
        assert.equal(squashRejected.outcome, "op_rejected", JSON.stringify(squashRejected));
        assert.match(
          `${String(squashRejected.code ?? "")} ${String(squashRejected.rejectionExplanation ?? "")}`,
          /invalid|mergeMethod|forbidden|dec_mras7lmq/u,
        );

        // Negative control 4: worker executionPrincipal cannot self-land.
        const deniedWorker = await f.cell().run(
          { kind: "task-land", taskId },
          withPolicyGroup(
            {
              actor: { principal: owner.actor.principal, executor: { kind: "agent", id: "worker-self" } },
              source: "local",
              executionPrincipal: {
                personId: owner.actor.principal.personId,
                repoId: "completion-review",
                dispatchId: "dispatch_self",
                runtimeSessionId: "rts_self",
                taskId,
                executionId,
                role: "worker",
                source: "local",
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            },
            "admin",
          ),
        );
        assert.equal(deniedWorker.outcome, "op_rejected", JSON.stringify(deniedWorker));
        assert.equal((deniedWorker as { readonly status?: string }).status, "rejected", JSON.stringify(deniedWorker));

        // Operational PR actions: rerun failed checks and update branch.
        const rerunReceipt = await f.run({ kind: "task-pr-rerun-failed", taskId });
        assert.equal(rerunReceipt.outcome, "applied", JSON.stringify(rerunReceipt));
        const updateReceipt = await f.run({ kind: "task-pr-update-branch", taskId });
        assert.equal(updateReceipt.outcome, "applied", JSON.stringify(updateReceipt));

        // Flip checks to green and execute controlled task-land.
        checksFailed = false;
        const landed = await f.run({ kind: "task-land", taskId });
        assert.equal(landed.outcome, "applied", JSON.stringify(landed));
        assert.ok(mergeSha, "merge-commit sha should be returned from GitHub");
        assert.match(String(landed.summary), new RegExp(mergeSha, "u"));

        const shownAfter = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence)) as {
          readonly task: { readonly status: string };
          readonly executions: readonly {
            readonly executionId: string;
            readonly annotations?: readonly { readonly kind: string; readonly note: string }[];
          }[];
        };
        assert.equal(shownAfter.task.status, "done");
        const execAfter = shownAfter.executions.find((entry) => entry.executionId === executionId);
        assert.ok(
          execAfter?.annotations?.some((entry) => entry.note === `merge_commit_sha:${mergeSha}`),
          "task-land must annotate merge_commit_sha on the landed execution",
        );
      },
    );
  } finally {
    cleanupBare?.();
    await f.close();
  }
});

test("guarded task-land also merges GitLab MR with squash:false and completes task", async () => {
  const originUrl = "https://gitlab.com/acme/widget.git";
  let bareDir = "";
  const hostingCredentials = {
    GITLAB_TOKEN: "glpat_integration_secret_456",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_KEY_0: "",
    GIT_CONFIG_VALUE_0: "",
  };
  const f = await fixture(false, true, false, false, false, {
    autoSubmit: false,
    guiDelivery: true,
    submitCommit: true,
    create: { presetId: "standard-task" },
    openCell: (input) =>
      openInProcessHostingCell({
        ...input,
        runtimeInstances: () =>
          (input.runtimeInstances?.() ?? []).map((row) => ({
            ...row,
            hostingCredentialState: "configured" as const,
          })) as unknown as NonNullable<ReturnType<NonNullable<typeof input.runtimeInstances>>>,
        prepareDaemonGitEnvironment: async () => ({ ...hostingCredentials }),
      }),
  });
  let cleanupBare: (() => void) | null = null;
  try {
    await f.install();
    assert.equal((await f.submit()).outcome, "applied");
    const shownBefore = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence)) as {
      readonly executions: readonly {
        readonly executionId: string;
        readonly submission?: { readonly commitSha?: string | null };
      }[];
    };
    const frozenSha = shownBefore.executions.find((entry) => entry.executionId === executionId)?.submission?.commitSha;
    assert.ok(frozenSha);

    const bare = createBareOriginRemote(f.root);
    bareDir = bare.bareDir;
    cleanupBare = bare.cleanup;
    hostingCredentials.GIT_CONFIG_COUNT = "1";
    hostingCredentials.GIT_CONFIG_KEY_0 = `url.${bare.bareUrl}.insteadOf`;
    hostingCredentials.GIT_CONFIG_VALUE_0 = originUrl;
    execFileSync("git", ["-C", f.root, "remote", "add", "origin", originUrl], { stdio: "ignore" });
    execFileSync("git", ["-C", bareDir, "update-ref", `refs/heads/${taskId}`, frozenSha], { stdio: "ignore" });

    await f.waitForLaunches(1);
    const dispatch = f
      .events()
      .find((event) => event.type === "runtime_dispatch_requested" && event.payload.executionId === executionId);
    assert.ok(dispatch?.type === "runtime_dispatch_requested");
    await f.reviewDispatchedArtifacts(
      dispatch.payload.runtimeSessionId,
      dispatch.payload.dispatchId,
      executionId,
      "approved",
    );
    await f.settleReview(dispatch.payload.dispatchId, dispatch.payload.runtimeSessionId, "Approved review.");

    let mergeSha: string | null = null;
    await withMockFetch(
      ({ url, method, body }) => {
        if (
          (url.includes(`/merge_requests?state=opened&source_branch=${taskId}`) ||
            url.includes(`/merge_requests?state=all&source_branch=${taskId}`)) &&
          method === "GET"
        ) {
          return { status: 200, body: [{ iid: 21, source_branch: taskId }] };
        }
        if (url.endsWith("/merge_requests/21") && method === "GET") {
          return {
            status: 200,
            body: {
              iid: 21,
              state: mergeSha ? "merged" : "opened",
              draft: false,
              web_url: "https://gitlab.com/acme/widget/-/merge_requests/21",
              target_branch: "main",
              source_branch: taskId,
              sha: frozenSha,
              merge_commit_sha: mergeSha,
              source_project_id: 1,
              target_project_id: 1,
              detailed_merge_status: "mergeable",
              merge_status: "can_be_merged",
              has_conflicts: false,
            },
          };
        }
        if (url.endsWith("/merge_requests/21/pipelines?per_page=5") && method === "GET") {
          return { status: 200, body: [{ id: 61, status: "success" }] };
        }
        if (url.endsWith("/pipelines/61/jobs?per_page=100&page=1") && method === "GET") {
          return { status: 200, body: [{ id: 1, name: "ci", status: "success", allow_failure: false }] };
        }
        if (url.endsWith("/merge_requests/21/merge") && method === "PUT") {
          assert.deepEqual(body, { sha: frozenSha, squash: false });
          mergeSha = createRemoteMergeCommit(bareDir, frozenSha, "main");
          return { status: 200, body: { iid: 21, merge_commit_sha: mergeSha } };
        }
        throw new Error(`Unexpected GitLab call: ${method} ${url}`);
      },
      async () => {
        const landed = await f.run({ kind: "task-land", taskId });
        assert.equal(landed.outcome, "applied", JSON.stringify(landed));
        const shownAfter = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence)) as {
          readonly task: { readonly status: string };
        };
        assert.equal(shownAfter.task.status, "done");
      },
    );
  } finally {
    cleanupBare?.();
    await f.close();
  }
});

test("guarded task-land refuses GitLab MR when a failed or pending job sits beyond page 1", async () => {
  const originUrl = "https://gitlab.com/acme/widget.git";
  let bareDir = "";
  const hostingCredentials = {
    GITLAB_TOKEN: "glpat_integration_secret_789",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_KEY_0: "",
    GIT_CONFIG_VALUE_0: "",
  };
  const f = await fixture(false, true, false, false, false, {
    autoSubmit: false,
    guiDelivery: true,
    submitCommit: true,
    create: { presetId: "standard-task" },
    openCell: (input) =>
      openInProcessHostingCell({
        ...input,
        runtimeInstances: () =>
          (input.runtimeInstances?.() ?? []).map((row) => ({
            ...row,
            hostingCredentialState: "configured" as const,
          })) as unknown as NonNullable<ReturnType<NonNullable<typeof input.runtimeInstances>>>,
        prepareDaemonGitEnvironment: async () => ({ ...hostingCredentials }),
      }),
  });
  let cleanupBare: (() => void) | null = null;
  try {
    await f.install();
    assert.equal((await f.submit()).outcome, "applied");
    const shownBefore = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence)) as {
      readonly executions: readonly {
        readonly executionId: string;
        readonly submission?: { readonly commitSha?: string | null };
      }[];
    };
    const frozenSha = shownBefore.executions.find((entry) => entry.executionId === executionId)?.submission?.commitSha;
    assert.ok(frozenSha);

    const bare = createBareOriginRemote(f.root);
    bareDir = bare.bareDir;
    cleanupBare = bare.cleanup;
    hostingCredentials.GIT_CONFIG_COUNT = "1";
    hostingCredentials.GIT_CONFIG_KEY_0 = `url.${bare.bareUrl}.insteadOf`;
    hostingCredentials.GIT_CONFIG_VALUE_0 = originUrl;
    execFileSync("git", ["-C", f.root, "remote", "add", "origin", originUrl], { stdio: "ignore" });
    execFileSync("git", ["-C", bareDir, "update-ref", `refs/heads/${taskId}`, frozenSha], { stdio: "ignore" });

    await f.waitForLaunches(1);
    const dispatch = f
      .events()
      .find((event) => event.type === "runtime_dispatch_requested" && event.payload.executionId === executionId);
    assert.ok(dispatch?.type === "runtime_dispatch_requested");
    await f.reviewDispatchedArtifacts(
      dispatch.payload.runtimeSessionId,
      dispatch.payload.dispatchId,
      executionId,
      "approved",
    );
    await f.settleReview(dispatch.payload.dispatchId, dispatch.payload.runtimeSessionId, "Approved review.");

    const page1Jobs = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: `page1-job-${index + 1}`,
      status: "success",
      allow_failure: false,
    }));
    let page2JobStatus: "failed" | "running" | "success" = "failed";
    let mergeSha: string | null = null;

    await withMockFetch(
      ({ url, method, body }) => {
        if (
          (url.includes(`/merge_requests?state=opened&source_branch=${taskId}`) ||
            url.includes(`/merge_requests?state=all&source_branch=${taskId}`)) &&
          method === "GET"
        ) {
          return { status: 200, body: [{ iid: 29, source_branch: taskId }] };
        }
        if (url.endsWith("/merge_requests/29") && method === "GET") {
          return {
            status: 200,
            body: {
              iid: 29,
              state: mergeSha ? "merged" : "opened",
              draft: false,
              web_url: "https://gitlab.com/acme/widget/-/merge_requests/29",
              target_branch: "main",
              source_branch: taskId,
              sha: frozenSha,
              merge_commit_sha: mergeSha,
              source_project_id: 1,
              target_project_id: 1,
              detailed_merge_status: "mergeable",
              merge_status: "can_be_merged",
              has_conflicts: false,
            },
          };
        }
        if (url.endsWith("/merge_requests/29/pipelines?per_page=5") && method === "GET") {
          return {
            status: 200,
            body: [{ id: 62, status: page2JobStatus === "success" ? "success" : page2JobStatus }],
          };
        }
        if (url.includes("/pipelines/62/jobs?per_page=100&page=") && method === "GET") {
          const page = Number(new URL(url).searchParams.get("page") ?? "1");
          if (page === 1) {
            return { status: 200, headers: { "x-next-page": "2" }, body: page1Jobs };
          }
          if (page === 2) {
            return {
              status: 200,
              headers: { "x-next-page": "" },
              body: [{ id: 101, name: "page2-critical-e2e", status: page2JobStatus, allow_failure: false }],
            };
          }
          return { status: 200, body: [] };
        }
        if (url.endsWith("/merge_requests/29/merge") && method === "PUT") {
          assert.deepEqual(body, { sha: frozenSha, squash: false });
          mergeSha = createRemoteMergeCommit(bareDir, frozenSha, "main");
          return { status: 200, body: { iid: 29, merge_commit_sha: mergeSha } };
        }
        throw new Error(`Unexpected GitLab paginated contract call: ${method} ${url}`);
      },
      async (calls) => {
        const rejectedFailed = await f.run({ kind: "task-land", taskId });
        assert.equal(rejectedFailed.outcome, "op_rejected", JSON.stringify(rejectedFailed));
        assert.match(
          `${String(rejectedFailed.code ?? "")} ${String(rejectedFailed.rejectionExplanation ?? "")}`,
          /pr_checks_failed|page2-critical-e2e/u,
        );
        assert.equal(
          calls.some((call) => call.url.endsWith("/merge")),
          false,
        );

        page2JobStatus = "running";
        const rejectedPending = await f.run({ kind: "task-land", taskId });
        assert.equal(rejectedPending.outcome, "op_rejected", JSON.stringify(rejectedPending));
        assert.match(
          `${String(rejectedPending.code ?? "")} ${String(rejectedPending.rejectionExplanation ?? "")}`,
          /pr_checks_pending|page2-critical-e2e/u,
        );
        assert.equal(
          calls.some((call) => call.url.endsWith("/merge")),
          false,
        );

        const shownStillInReview = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence)) as {
          readonly task: { readonly status: string };
        };
        assert.equal(shownStillInReview.task.status, "in_review");

        page2JobStatus = "success";
        const landed = await f.run({ kind: "task-land", taskId });
        assert.equal(landed.outcome, "applied", JSON.stringify(landed));
        const shownDone = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence)) as {
          readonly task: { readonly status: string };
        };
        assert.equal(shownDone.task.status, "done");
      },
    );
  } finally {
    cleanupBare?.();
    await f.close();
  }
});
