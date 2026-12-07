// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { classifyTextualArtifactPath, sha256Bytes, sha256Text } from "@harness-anything/kernel";
import { runFleetTaskCommandClient, runFleetUploadClient } from "../src/daemon-host/fleet/peer.ts";
import { applyFleetMirrorCut, locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function createStrictOriginFixture(
  t: Parameters<typeof fleetNodeClaimFixture>[0],
): Promise<Awaited<ReturnType<typeof fleetNodeClaimFixture>>> {
  return fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, false, {}, async (repo) => {
    const defaultBranch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    writeFileSync(
      path.join(repo, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: lease\nsettings:\n  closeout:\n    profile: strict\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    git(repo, "add", "harness");
    git(repo, "commit", "-qm", "strict closeout");
    const origin = path.join(path.dirname(repo), "origin.git");
    git(path.dirname(repo), "clone", "--bare", "--no-local", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    if (defaultBranch !== "main") {
      git(repo, "push", "-q", "origin", `${defaultBranch}:refs/heads/main`);
    }
    git(repo, "fetch", "origin");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  });
}

function pushTaskBranchCommit(
  repoDir: string,
  branchName: string,
  fileName: string,
  content: string,
  mergeToMain = false,
): { readonly commitSha: string; readonly mergeSha: string | null } {
  const defaultBranch = git(repoDir, "rev-parse", "--abbrev-ref", "HEAD"),
    originUrl = git(repoDir, "remote", "get-url", "origin"),
    cloneDir = mkdtempSync(path.join(tmpdir(), `ha-edge-branch-`));
  try {
    const headSha = git(repoDir, "rev-parse", defaultBranch);
    if (git(repoDir, "rev-list", "--count", `origin/${defaultBranch}..${headSha}`) !== "0") {
      git(
        repoDir,
        "push",
        "-q",
        "origin",
        `${headSha}:refs/heads/${defaultBranch}`,
        ...(defaultBranch === "main" ? [] : [`${headSha}:refs/heads/main`]),
      );
    }
    execFileSync("git", ["clone", originUrl, cloneDir], { encoding: "utf8" });
    git(cloneDir, "config", "user.email", "test@example.com");
    git(cloneDir, "config", "user.name", "Harness Test");
    const hasRemoteBranch = git(cloneDir, "ls-remote", "--heads", "origin", branchName).length > 0;
    git(cloneDir, "checkout", ...(hasRemoteBranch ? [branchName] : ["-b", branchName]));
    writeFileSync(path.join(cloneDir, fileName), content);
    git(cloneDir, "add", fileName);
    git(cloneDir, "commit", "-qm", `feat: ${branchName} ${fileName}`);
    const commitSha = git(cloneDir, "rev-parse", "HEAD");
    git(cloneDir, "push", "-u", "origin", branchName);
    let mergeSha: string | null = null;
    if (mergeToMain) {
      git(cloneDir, "checkout", defaultBranch);
      git(cloneDir, "merge", "--no-ff", "-m", `Merge ${branchName}`, branchName);
      mergeSha = git(cloneDir, "rev-parse", "HEAD");
      git(
        cloneDir,
        "push",
        "origin",
        `${mergeSha}:refs/heads/${defaultBranch}`,
        ...(defaultBranch === "main" ? [] : [`${mergeSha}:refs/heads/main`]),
      );
    }
    git(repoDir, "fetch", "origin");
    if (mergeToMain) git(repoDir, "merge", "--no-edit", `origin/${defaultBranch}`);
    return { commitSha, mergeSha };
  } finally {
    removeTempRepository(cloneDir);
  }
}

function writeCloseoutFiles(
  harnessRoot: string,
  packagePath: string,
  summary: string,
  artifactBody = "# Deliverable\n\nVerified output.\n",
): void {
  const packageDir = path.join(harnessRoot, ...packagePath.split("/"));
  mkdirSync(path.join(packageDir, "artifacts"), { recursive: true });
  writeFileSync(path.join(packageDir, "artifacts", "deliverable.md"), artifactBody);
  writeFileSync(
    path.join(packageDir, "closeout.md"),
    [
      "# Closeout",
      "",
      "## Summary",
      "",
      summary,
      "",
      "## What Changed",
      "",
      "- Implemented the verified task delivery.",
      "",
      "## Verification",
      "",
      "- Verified through the isolated integration fixture.",
      "",
      "## Residual Risk",
      "",
      "None.",
      "",
      "## Same Mechanism Elsewhere",
      "",
      "Checked.",
      "",
      "## 摘要",
      "",
      summary,
      "",
      "## 验证",
      "",
      "- 隔离集成测试通过。",
      "",
    ].join("\n"),
  );
}

test(
  "edge task-complete on in_review merged-PR rework task succeeds without execution_scope_mismatch when residual dirty docs exist",
  { timeout: 120_000 },
  async (t) => {
    const f = await createStrictOriginFixture(t);
    const edge = await fleetEdgeHostFixture(t, f);

    const created = await f.command("node-one", {
      kind: "task-create",
      taskId: "task-in-review-dirty",
      title: "In-review merged rework task with residual dirty docs",
      riskTier: "medium",
    });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const packagePath = String(created.receipt?.packagePath);

    // Record a semantic Fact so closeout fact-disposition passes without extra flags.
    const recordedFact = await f.command("node-one", {
      kind: "fact-record",
      taskId: "task-in-review-dirty",
      statement: "Edge task-complete must ignore residual dirty docs after submit.",
      evidenceSource: "test:task-complete-edge-docs",
      confidence: "high",
      memoryClass: "semantic",
    });
    assert.equal(recordedFact.outcome, "applied", JSON.stringify(recordedFact));

    // Round 0: start, submit, and receive changes_requested to simulate a rework task.
    assert.equal(
      (await f.command("node-one", { kind: "task-start", taskId: "task-in-review-dirty", executionId: "exe-r0" }))
        .outcome,
      "applied",
    );
    const r0Commit = pushTaskBranchCommit(f.repo, "task-in-review-dirty", "delivery.txt", "round 0\n").commitSha;
    writeCloseoutFiles(path.join(f.repo, "harness"), packagePath, `Round 0 delivery ${r0Commit}.`);
    assert.equal(
      (
        await f.host.run(
          "lease-repo",
          { kind: "doc-submit", paths: [`${packagePath}/closeout.md`, `${packagePath}/artifacts/deliverable.md`] },
          localAuthFixture(),
        )
      ).outcome,
      "applied",
    );
    const submit0 = await f.command("node-one", {
      kind: "task-submit",
      taskId: "task-in-review-dirty",
      executionId: "exe-r0",
      commitSha: r0Commit,
    });
    assert.equal(submit0.outcome, "applied", JSON.stringify(submit0));

    mkdirSync(path.join(f.repo, "harness", ...packagePath.split("/"), "artifacts", "reports"), { recursive: true });
    writeFileSync(
      path.join(f.repo, "harness", ...packagePath.split("/"), "artifacts", "reports", "r0.md"),
      "# Review r0\n\nNeeds rework.\n",
    );
    writeFileSync(
      path.join(f.repo, "review-r0.json"),
      JSON.stringify({
        verdict: "changes_requested",
        reason: "Needs one more commit.",
        evidenceChecked: ["delivery.txt"],
        findings: [{ findingId: "F1", blocking: true, category: "correctness", text: "Add round 1 delivery." }],
        resolutions: [],
      }),
    );
    const review0 = await f.host.run(
      "lease-repo",
      {
        kind: "task-review-execution",
        taskId: "task-in-review-dirty",
        executionId: "exe-r0",
        reviewId: "review-r0",
        fromFile: "review-r0.json",
      },
      localAuthFixture(),
    );
    assert.equal(review0.outcome, "applied", JSON.stringify(review0));

    // Round 1 (rework): start, commit rework, merge PR into origin/main, submit, review approve + consent.
    assert.equal(
      (await f.command("node-one", { kind: "task-start", taskId: "task-in-review-dirty", executionId: "exe-r1" }))
        .outcome,
      "applied",
    );
    const r1 = pushTaskBranchCommit(f.repo, "task-in-review-dirty", "delivery.txt", "round 1\n", true),
      r1Commit = r1.commitSha,
      mergeSha = r1.mergeSha!;

    await f.host.settleMaterialization("lease-repo", "before round 1 doc-materialize");
    assert.equal(
      (await f.host.run("lease-repo", { kind: "doc-materialize", paths: [], all: true }, localAuthFixture())).outcome,
      "applied",
    );
    const canonicalCloseoutSummary = `Round 1 delivery ${r1Commit} merged at ${mergeSha}.`;
    writeCloseoutFiles(
      path.join(f.repo, "harness"),
      packagePath,
      canonicalCloseoutSummary,
      `# Deliverable\n\nVerified round 1 ${r1Commit} output.\n`,
    );
    const docSubmit1 = await f.host.run(
      "lease-repo",
      { kind: "doc-submit", paths: [`${packagePath}/closeout.md`, `${packagePath}/artifacts/deliverable.md`] },
      localAuthFixture(),
    );
    assert.equal(docSubmit1.outcome, "applied", JSON.stringify(docSubmit1));
    assert.equal(
      (
        await f.command("node-one", {
          kind: "task-respond-review",
          taskId: "task-in-review-dirty",
          executionId: "exe-r1",
          responses: [
            {
              reviewId: "review-r0",
              findingId: "F1",
              disposition: "adopt",
              rationale: "Round 1 addresses blocking finding F1.",
            },
          ],
        })
      ).outcome,
      "applied",
    );
    const submit1 = await f.command("node-one", {
      kind: "task-submit",
      taskId: "task-in-review-dirty",
      executionId: "exe-r1",
      commitSha: r1Commit,
    });
    assert.equal(submit1.outcome, "applied", JSON.stringify(submit1));

    const annotated = await f.host.run(
      "lease-repo",
      {
        kind: "task-annotate",
        taskId: "task-in-review-dirty",
        executionId: "exe-r1",
        note: `merge_commit_sha:${mergeSha}`,
      },
      localAuthFixture(),
    );
    assert.equal(annotated.outcome, "applied", JSON.stringify(annotated));

    writeFileSync(
      path.join(f.repo, "harness", ...packagePath.split("/"), "artifacts", "reports", "r1.md"),
      "# Review r1\n\nApproved after rework.\n",
    );
    writeFileSync(
      path.join(f.repo, "review-r1.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Rework delivery verified.",
        evidenceChecked: ["delivery.txt"],
        findings: [],
        resolutions: [],
      }),
    );
    const review1 = await f.host.run(
      "lease-repo",
      {
        kind: "task-review-execution",
        taskId: "task-in-review-dirty",
        executionId: "exe-r1",
        reviewId: "review-r1",
        fromFile: "review-r1.json",
      },
      localAuthFixture(),
    );
    assert.equal(review1.outcome, "applied", JSON.stringify(review1));
    await waitForFleetPublication(f.host, "lease-repo", String(review1.opId), localAuthFixture());

    const consent = await f.host.run(
      "lease-repo",
      { kind: "task-review-consent", taskId: "task-in-review-dirty", executionId: "exe-r1", reviewId: "review-r1" },
      localAuthFixture(),
    );
    assert.equal(consent.outcome, "applied", JSON.stringify(consent));
    await waitForFleetPublication(f.host, "lease-repo", String(consent.opId), localAuthFixture());

    // Pull edge replica & materialize mirror so edge knows the task is `in_review`.
    await catchUpReplica({
      ...f.peer("node-one"),
      viewRoot: edge.viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
    });
    const pull = applyFleetMirrorCut(edge.viewRoot, "lease-repo", edge.edgeRoot, "pull", {
      kind: "task-docs",
      taskId: "task-in-review-dirty",
    });
    assert.equal(pull.outcome, "applied", JSON.stringify(pull));

    // Create residual dirty task files in BOTH edge workspace harness/tasks/<pkg> AND .worktrees/<taskId>/harness/tasks/<pkg>!
    const edgeCloseoutPath = path.join(edge.edgeRoot, "harness", ...packagePath.split("/"), "closeout.md");
    mkdirSync(path.dirname(edgeCloseoutPath), { recursive: true });
    const edgeDirtyCloseout = readFileSync(edgeCloseoutPath, "utf8") + "\n<!-- residual dirty edge edit -->\n";
    writeFileSync(edgeCloseoutPath, edgeDirtyCloseout);

    const worktreeRoot = path.join(edge.edgeRoot, ".worktrees", "task-in-review-dirty");
    mkdirSync(path.dirname(worktreeRoot), { recursive: true });
    git(edge.edgeRoot, "worktree", "add", "-b", "task-in-review-dirty", worktreeRoot, "HEAD");
    const wtArtifactPath = path.join(worktreeRoot, "harness", ...packagePath.split("/"), "artifacts", "residual.md");
    mkdirSync(path.dirname(wtArtifactPath), { recursive: true });
    writeFileSync(wtArtifactPath, "# Residual dirty worktree artifact\n\nMust never be written on task-complete.\n");

    // 1. Direct edge command must NOT fail with execution_scope_mismatch and must complete the task!
    const completedEdge = await edge.command({ kind: "task-complete", taskId: "task-in-review-dirty" });
    assert.equal(completedEdge.outcome, "applied", JSON.stringify(completedEdge));

    // Confirm dirty docs were NOT written to the canonical ledger.
    const shownCloseout = await f.host.run(
      "lease-repo",
      { kind: "doc-show", path: `${packagePath}/closeout.md` },
      localAuthFixture(),
    );
    assert.equal(shownCloseout.outcome, "applied", JSON.stringify(shownCloseout));
    assert.doesNotMatch(String(shownCloseout.evidence), /residual dirty edge edit/u);
    const shownResidual = await f.host.run(
      "lease-repo",
      { kind: "doc-show", path: `${packagePath}/artifacts/residual.md` },
      localAuthFixture(),
    );
    assert.equal(shownResidual.outcome, "op_rejected", "residual worktree file must not be written to ledger");

    // 2. Also verify N-1 edge build / stale-replica edge carrying docChanges on task-complete in in_review is accepted without writing dirty docs!
    const createdN1 = await f.command("node-one", {
      kind: "task-create",
      taskId: "task-n1-in-review",
      title: "N-1 edge docChanges on in_review task-complete",
      riskTier: "medium",
    });
    assert.equal(createdN1.outcome, "applied", JSON.stringify(createdN1));
    const n1Pkg = String(createdN1.receipt?.packagePath);
    assert.equal(
      (await f.command("node-one", { kind: "task-start", taskId: "task-n1-in-review", executionId: "exe-n1" })).outcome,
      "applied",
    );
    git(f.repo, "branch", "-f", "task-n1-in-review", r1Commit);
    git(f.repo, "push", "origin", "task-n1-in-review");
    writeCloseoutFiles(path.join(f.repo, "harness"), n1Pkg, `Merged ${mergeSha}.`);
    assert.equal(
      (
        await f.host.run(
          "lease-repo",
          { kind: "doc-submit", paths: [`${n1Pkg}/closeout.md`, `${n1Pkg}/artifacts/deliverable.md`] },
          localAuthFixture(),
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await f.command("node-one", {
          kind: "task-submit",
          taskId: "task-n1-in-review",
          executionId: "exe-n1",
          commitSha: r1Commit,
        })
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await f.host.run(
          "lease-repo",
          {
            kind: "task-annotate",
            taskId: "task-n1-in-review",
            executionId: "exe-n1",
            note: `merge_commit_sha:${mergeSha}`,
          },
          localAuthFixture(),
        )
      ).outcome,
      "applied",
    );
    mkdirSync(path.join(f.repo, "harness", ...n1Pkg.split("/"), "artifacts", "reports"), { recursive: true });
    writeFileSync(
      path.join(f.repo, "harness", ...n1Pkg.split("/"), "artifacts", "reports", "n1.md"),
      "# Review n1\n\nApproved.\n",
    );
    assert.equal(
      (
        await f.host.run(
          "lease-repo",
          {
            kind: "task-review-execution",
            taskId: "task-n1-in-review",
            executionId: "exe-n1",
            reviewId: "review-n1",
            fromFile: "review-r1.json",
          },
          localAuthFixture(),
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await f.host.run(
          "lease-repo",
          { kind: "task-review-consent", taskId: "task-n1-in-review", executionId: "exe-n1", reviewId: "review-n1" },
          localAuthFixture(),
        )
      ).outcome,
      "applied",
    );
    await f.host.settleMaterialization("lease-repo", "before N-1 complete");
    const dirtyN1Path = `${n1Pkg}/artifacts/n1-residual.md`,
      dirtyN1Body = "# Residual N-1 dirty artifact\n\nMust be recycled, not written.\n",
      classification = classifyTextualArtifactPath(dirtyN1Path)!;
    const [uploadedN1] = await runFleetUploadClient({
      ...f.peer("node-one"),
      changes: [{ path: dirtyN1Path, body: dirtyN1Body }],
    });
    const completedN1 = await runFleetTaskCommandClient({
      ...f.peer("node-one"),
      opId: randomUUID(),
      taskId: "task-n1-in-review",
      action: { kind: "task-complete", taskId: "task-n1-in-review" },
      waitMs: 5_000,
      docChanges: [
        {
          path: dirtyN1Path,
          baseBlobSha256: null,
          policyId: classification.policyId,
          candidate: { ...uploadedN1!, sha256: sha256Bytes(Buffer.from(dirtyN1Body)) },
        },
      ],
    });
    assert.equal(completedN1.outcome, "applied", JSON.stringify(completedN1));
    assert.equal(
      (await f.host.run("lease-repo", { kind: "doc-show", path: dirtyN1Path }, localAuthFixture())).outcome,
      "op_rejected",
      "N-1 carried docChanges on in_review task-complete must not be written to ledger",
    );

    // 3. Negative control: unleased non-exempt task-transition carrying docChanges still rejects with execution_scope_mismatch.
    const negPath = `${n1Pkg}/artifacts/neg.md`,
      negBody = "# Unauthorized edge doc write\n";
    const [uploadedNeg] = await runFleetUploadClient({
      ...f.peer("node-one"),
      changes: [{ path: negPath, body: negBody }],
    });
    const negTransition = await runFleetTaskCommandClient({
      ...f.peer("node-one"),
      opId: randomUUID(),
      taskId: "task-n1-in-review",
      action: { kind: "task-transition", taskId: "task-n1-in-review", status: "active", reason: "Must fail" },
      waitMs: 5_000,
      docChanges: [
        {
          path: negPath,
          baseBlobSha256: null,
          policyId: classifyTextualArtifactPath(negPath)!.policyId,
          candidate: { ...uploadedNeg!, sha256: sha256Text(negBody) },
        },
      ],
    });
    assert.equal(negTransition.outcome, "op_rejected", JSON.stringify(negTransition));
    assert.equal(negTransition.code, "execution_scope_mismatch", JSON.stringify(negTransition));
  },
);

test(
  "edge task-complete on planned/active task preserves PR #5036 auto-settle and syncs closeout.md",
  { timeout: 120_000 },
  async (t) => {
    const f = await createStrictOriginFixture(t);
    const edge = await fleetEdgeHostFixture(t, f);

    const created = await f.command("node-one", {
      kind: "task-create",
      taskId: "task-edge-auto-settle",
      title: "Edge planned task auto-settles via task-complete",
      presetId: "docs-task",
      riskTier: "high",
    });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const packagePath = String(created.receipt?.packagePath);

    // Pull edge view so edge has the planned task and its mirror package.
    await catchUpReplica({
      ...f.peer("node-one"),
      viewRoot: edge.viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
    });
    const pull = applyFleetMirrorCut(edge.viewRoot, "lease-repo", edge.edgeRoot, "pull", {
      kind: "task-docs",
      taskId: "task-edge-auto-settle",
    });
    assert.equal(pull.outcome, "applied", JSON.stringify(pull));
    assert.ok(locateFleetMirrorView(edge.viewRoot, "lease-repo", "node-one"));

    // Write closeout.md and deliverable on Edge WITHOUT calling doc-submit or task-submit separately.
    const edgeSummary = "Edge auto-settle synced closeout.md and submitted in one command.";
    writeCloseoutFiles(path.join(edge.edgeRoot, "harness"), packagePath, edgeSummary);

    const completed = await edge.command({ kind: "task-complete", taskId: "task-edge-auto-settle" });
    assert.notEqual(completed.code, "execution_scope_mismatch", JSON.stringify(completed));
    assert.equal(completed.code, "executor_missing", JSON.stringify(completed));
    const settleSteps = (completed.steps as readonly Record<string, unknown>[] | undefined) ?? [];
    assert.ok(
      settleSteps.some((step) => step.outcome === "applied" && Boolean(step.executionId)),
      JSON.stringify(completed),
    );

    // Verify Center ledger received Edge's closeout.md and task reached in_review/review via auto-settle.
    const shownCloseout = await f.host.run(
      "lease-repo",
      { kind: "doc-show", path: `${packagePath}/closeout.md` },
      localAuthFixture(),
    );
    assert.equal(shownCloseout.outcome, "applied", JSON.stringify(shownCloseout));
    assert.match(String(shownCloseout.evidence), new RegExp(edgeSummary, "u"));

    const shownTask = await f.host.run(
      "lease-repo",
      { kind: "task-show", taskId: "task-edge-auto-settle" },
      localAuthFixture(),
    );
    assert.equal(JSON.parse(String(shownTask.evidence)).task.status, "in_review");
  },
);
