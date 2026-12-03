// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { submissionDigest } from "@harness-anything/kernel";
import { workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { executionId, fixture, owner, reviewerExecutionBinding, taskId } from "./task-completion-review.fixture.ts";

const amendDigestTimeoutMs = process.platform === "win32" ? 120_000 : 30_000;

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

test(
  "submit --amend cancels live old-digest reviewer, rejects stale review-execution, and lets the replacement cut pass",
  { timeout: amendDigestTimeoutMs },
  async () => {
    const f = await fixture(false, true, false, false, false, { autoSubmit: false });
    try {
      await f.install();
      await f.submit();
      assert.equal(f.launches.length, 1);

      const submittedEvents = () => f.events().filter((event) => event.type === "execution_submitted");
      const firstSubmitted = submittedEvents().at(-1);
      assert.ok(firstSubmitted?.type === "execution_submitted" && firstSubmitted.payload.execution.submission);
      const firstDigest = submissionDigest(firstSubmitted.payload.execution.submission);

      const reviewDispatches = () =>
        f.events().filter((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer");
      const firstDispatch = reviewDispatches().at(-1);
      assert.ok(firstDispatch?.type === "runtime_dispatch_requested");
      assert.deepEqual(firstDispatch.payload.reviewTarget, {
        kind: "task",
        taskId,
        executionId,
        digest: firstDigest,
      });

      const amendReceipt = await f.amendSubmit("Amended cut v2");
      assert.equal(amendReceipt.outcome, "applied", JSON.stringify(amendReceipt));

      assert.equal(await f.awaitOutcome(firstDispatch.payload.runtimeSessionId), "cancelled");
      assert.equal(f.launches.length, 2, "amend must cancel old cut reviewer and launch replacement cut reviewer");

      const secondSubmitted = submittedEvents().at(-1);
      assert.ok(secondSubmitted?.type === "execution_submitted" && secondSubmitted.payload.execution.submission);
      const secondDigest = submissionDigest(secondSubmitted.payload.execution.submission);
      assert.notEqual(secondDigest, firstDigest);

      const secondDispatch = reviewDispatches().at(-1);
      assert.ok(secondDispatch?.type === "runtime_dispatch_requested");
      assert.notEqual(secondDispatch.payload.runtimeSessionId, firstDispatch.payload.runtimeSessionId);
      assert.notEqual(secondDispatch.payload.dispatchKey, firstDispatch.payload.dispatchKey);
      assert.deepEqual(secondDispatch.payload.reviewTarget, {
        kind: "task",
        taskId,
        executionId,
        digest: secondDigest,
      });

      // Re-amending with identical deliverables after cancelled-dispatch archive excludes runtime archive artifacts.
      const idempotentAmend = await f.amendSubmit("Amended cut v2");
      assert.equal(idempotentAmend.outcome, "applied", JSON.stringify(idempotentAmend));
      const reamendedSubmitted = submittedEvents().at(-1);
      assert.ok(reamendedSubmitted?.type === "execution_submitted" && reamendedSubmitted.payload.execution.submission);
      assert.equal(submissionDigest(reamendedSubmitted.payload.execution.submission), secondDigest);
      assert.equal(f.launches.length, 2, "runtime dispatch archive must not alter digest or cancel active cut review");

      // Old cut reviewer session cannot record a review against the amended cut.
      const stalePacket = `${f.packagePath}/artifacts/reports/review-${firstDispatch.payload.dispatchId}.json`;
      mkdirSync(path.dirname(path.join(f.root, "harness", stalePacket)), { recursive: true });
      writeFileSync(
        path.join(f.root, "harness", stalePacket),
        JSON.stringify({
          verdict: "approved",
          reason: "Stale D1 cut review attempting late write.",
          evidenceChecked: ["closeout.md"],
          findings: [],
          resolutions: [],
        }),
      );
      const staleReviewAttempt = await f.cell().run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId: `review-${firstDispatch.payload.dispatchId}`,
          fromFile: `harness/${stalePacket}`,
        },
        reviewerExecutionBinding(firstDispatch.payload.runtimeSessionId, firstDispatch.payload.dispatchId),
      );
      assert.equal(staleReviewAttempt.outcome, "op_rejected", JSON.stringify(staleReviewAttempt));
      assert.equal(staleReviewAttempt.code, "execution_credential_rejected", JSON.stringify(staleReviewAttempt));

      // Active D2 reviewer succeeds on first attempt.
      const freshReview = await f.review(
        secondDispatch.payload.runtimeSessionId,
        `review-${secondDispatch.payload.dispatchId}`,
      );
      assert.equal(freshReview.outcome, "applied", JSON.stringify(freshReview));
    } finally {
      await f.close();
    }
  },
);

test(
  "stale D1 review payload is rejected at runtime ingress and spawner after submit --amend (review_cut_superseded)",
  { timeout: amendDigestTimeoutMs },
  async () => {
    const f = await fixture(false, true, false, false, false, { autoSubmit: false });
    try {
      await f.install();
      await f.submit();
      const firstSubmitted = f.events().findLast((event) => event.type === "execution_submitted");
      assert.ok(firstSubmitted?.type === "execution_submitted" && firstSubmitted.payload.execution.submission);
      const firstDigest = submissionDigest(firstSubmitted.payload.execution.submission);
      const firstDispatch = f
        .events()
        .findLast((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer");
      assert.ok(firstDispatch?.type === "runtime_dispatch_requested");

      await f.amendSubmit("Amended cut supersedes stale ingress");
      const activeDispatchesBefore = f.launches.length;

      // Local spawner refuses stale D1 reviewTarget before spawn.
      await assert.rejects(
        () =>
          f.cell().spawnRuntime(
            {
              agentId: "closeout-reviewer",
              role: "reviewer",
              taskId,
              executionId,
              reviewTarget: { kind: "task", taskId, executionId, digest: firstDigest },
              dispatchKey: `${firstDispatch.payload.dispatchKey}:race`,
              prompt: "stale D1 review prompt",
            },
            owner,
          ),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          (error as { readonly code?: unknown }).code === "review_cut_superseded",
      );

      // Remote node ingress also refuses stale D1 reviewTarget / key with review_cut_superseded.
      const staleRemoteKey = `${firstDispatch.payload.dispatchKey}:remote-race`;
      const hash = createHash("sha256")
        .update(`${workspaceId("completion-review")}\0${staleRemoteKey}`)
        .digest("hex");
      const remoteBinding = {
        ...owner,
        source: { kind: "node" as const, nodeId: "node-remote-review" },
      };
      const ingressAction = {
        kind: "event" as const,
        opId: `op-stale-${hash.slice(0, 12)}`,
        type: "runtime_dispatch_requested" as const,
        dispatchContext: {
          role: "reviewer" as const,
          taskId,
          executionId,
          reviewerId: "closeout-reviewer",
          dispatchKey: staleRemoteKey,
          launchGeneration: 0,
        },
        payload: {
          agentId: "closeout-reviewer",
          role: "reviewer",
          taskId,
          executionId,
          reviewTarget: { kind: "task", taskId, executionId, digest: firstDigest },
          dispatchKey: staleRemoteKey,
          dispatchId: `dispatch_${hash.slice(0, 24)}`,
          runtimeSessionId: `runtime_${hash.slice(24, 48)}`,
          prompt: "stale D1 remote ingress prompt",
        },
      };
      try {
        const ingressReceipt = await f.cell().runtimeIngress(ingressAction, remoteBinding);
        assert.equal(ingressReceipt.outcome, "op_rejected", JSON.stringify(ingressReceipt));
        assert.equal(ingressReceipt.code, "review_cut_superseded", JSON.stringify(ingressReceipt));
      } catch (error) {
        assert.equal((error as { readonly code?: unknown }).code, "review_cut_superseded");
      }

      assert.equal(f.launches.length, activeDispatchesBefore);
    } finally {
      await f.close();
    }
  },
);

test(
  "pinned-commit review dispatch self-heals a corrupted non-git .worktrees/.review/<task-id>/<sha> directory",
  { timeout: amendDigestTimeoutMs },
  async () => {
    const f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      create: { presetId: "standard-task", riskTier: "medium" },
    });
    try {
      await f.install();
      const worktreeEntry = gitIn(f.root, "worktree", "list", "--porcelain")
        .split("\n\n")
        .find((entry) => entry.split("\n").includes(`branch refs/heads/${taskId}`));
      const worktreeLine = worktreeEntry?.split("\n").find((line) => line.startsWith("worktree "));
      assert.ok(worktreeLine, "expected bound worker worktree in git worktree list");
      const workerWorktree = path.resolve(worktreeLine.slice("worktree ".length));
      assert.equal(existsSync(workerWorktree), true);
      writeFileSync(path.join(workerWorktree, "README.md"), "# Reviewed delivery");
      gitIn(workerWorktree, "add", "README.md");
      gitIn(workerWorktree, "commit", "-qm", "test: seed reviewed README");
      const targetCommit = gitIn(workerWorktree, "rev-parse", "HEAD");
      // Pre-create a stale non-git directory at the pinned review worktree location.
      // Note fixture.submit() creates one --allow-empty commit on workerWorktree, so predict or point to next?
      // Wait: seed an existing non-git directory for the exact commit submitted manually via task-submit!
      writeFileSync(
        path.join(f.root, "harness", f.packagePath, "closeout.md"),
        "# Closeout\n\n## Summary\n\nReviewed delivery\n\n## Verification\n\nREADME bytes checked.\n\n" +
          "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nReview worktree recovery.\n",
      );
      const staleReviewDir = path.join(f.root, ".worktrees", ".review", taskId, targetCommit);
      mkdirSync(staleReviewDir, { recursive: true });
      writeFileSync(path.join(staleReviewDir, "stale-corrupt.txt"), "corrupt\n");

      const receipt = await f.cell().run(
        {
          kind: "task-submit",
          taskId,
          executionId,
          commitSha: targetCommit,
        },
        owner,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.equal(f.launches.length, 1, "self-healed review worktree must let reviewer spawn succeed");
      const launchedCwd = f.launches[0]!.cwd;
      assert.equal(path.normalize(launchedCwd), path.normalize(staleReviewDir));
      assert.equal(gitIn(launchedCwd, "rev-parse", "HEAD"), targetCommit);
      assert.equal(existsSync(path.join(launchedCwd, "stale-corrupt.txt")), false);
      assert.equal(existsSync(workerWorktree), true);

      // Re-verifying review works on the healed worktree and terminal settlement cleans it up.
      const dispatch = f
        .events()
        .findLast((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer");
      assert.ok(dispatch?.type === "runtime_dispatch_requested");
      const reviewReceipt = await f.review(dispatch.payload.runtimeSessionId, `review-${dispatch.payload.dispatchId}`);
      assert.equal(reviewReceipt.outcome, "applied", JSON.stringify(reviewReceipt));
      assert.equal(readFileSync(path.join(launchedCwd, "README.md"), "utf8"), "# Reviewed delivery");
    } finally {
      await f.close();
    }
  },
);
