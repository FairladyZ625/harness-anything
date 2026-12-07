// harness-test-tier: integration
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { seedBuiltinSchedules } from "../src/daemon-host/schedule-builtin-executor.ts";
import { readSubmissionArtifact } from "@harness-anything/application/commands";
import { makeTaskEventReader } from "@harness-anything/storage";
import { isTaskEvent } from "@harness-anything/kernel";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

async function submitBaselineTask(
  artifact: boolean,
  publicChange?: "add" | "delete" | "empty-commit" | "package" | "ignored",
) {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-only-submit-")),
    ledger = path.join(rootDir, "harness"),
    taskId = "task-artifact-only",
    executionId = "execution-artifact-only",
    repoId = workspaceId("artifact-only-submit"),
    holder = withPolicyGroup(
      {
        actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker" } },
        source: "local" as const,
      },
      "admin",
    );
  initRepo(rootDir);
  git(rootDir, "branch", "-M", "main");
  writeFileSync(path.join(rootDir, ".gitignore"), `${publicChange === "package" ? "" : "harness/\n"}.worktrees/\n`);
  git(rootDir, "add", ".gitignore");
  git(rootDir, "commit", "-qm", "test: fixture exclusions");
  git(rootDir, "checkout", "-qb", "other-task");
  writeFileSync(path.join(rootDir, "foreign.txt"), "Another task's delivery.\n");
  git(rootDir, "add", "foreign.txt");
  git(rootDir, "commit", "-qm", "test: foreign delivery");
  git(rootDir, "checkout", "-q", "main");
  git(rootDir, "merge", "--no-ff", "-qm", "test: foreign merge", "other-task");
  const baseline = git(rootDir, "rev-parse", "HEAD");
  mkdirSync(ledger);
  initRepo(ledger);
  writeFileSync(path.join(ledger, "harness.yaml"), "settings:\n  closeout:\n    profile: strict\n");
  const cell = await openBootstrappedRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "artifact-only-fixture",
  });
  try {
    await seedBuiltinSchedules({ cell, binding: holder });
    const created = await cell.run({ kind: "task-create", taskId, title: "Artifact-only task" }, holder);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, holder);
    const packagePath = String((created as { readonly packagePath?: string }).packagePath);
    await realizeTaskPlanFixture(
      rootDir,
      packagePath,
      async (documentPath) => {
        const receipt = await cell.run({ kind: "doc-submit", paths: [documentPath] }, holder);
        await waitForFixturePublication(cell, receipt.opId, holder);
        return receipt;
      },
      "Artifact-only task",
    );
    const started = await cell.run({ kind: "task-start", taskId, executionId }, holder);
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    await waitForFixturePublication(cell, started.opId, holder);
    const worker = path.join(rootDir, ".worktrees", taskId);
    assert.equal(git(worker, "rev-parse", "HEAD"), baseline);
    if (publicChange === "add") {
      writeFileSync(path.join(worker, "delivery.txt"), "Public delivery.\n");
      git(worker, "add", "delivery.txt");
      git(worker, "commit", "-qm", "test: public delivery");
    } else if (publicChange === "delete") {
      git(worker, "rm", "foreign.txt");
      git(worker, "commit", "-qm", "test: public deletion");
    } else if (publicChange === "empty-commit") {
      git(worker, "commit", "--allow-empty", "-qm", "test: empty delivery");
    } else if (publicChange === "package" || publicChange === "ignored") {
      const report = `harness/${packagePath}/artifacts/report.md`;
      mkdirSync(path.dirname(path.join(worker, report)), { recursive: true });
      writeFileSync(path.join(worker, report), "# Accepted report\n");
      git(worker, "add", ...(publicChange === "ignored" ? ["-f"] : []), report);
      git(worker, "commit", "-qm", "test: historical package-only cut");
    }
    const deliveryHead = git(worker, "rev-parse", "HEAD"),
      hasPublicDiff = publicChange === "add" || publicChange === "delete";
    if (artifact) {
      mkdirSync(path.join(ledger, packagePath, "artifacts"), { recursive: true });
      writeFileSync(path.join(ledger, packagePath, "artifacts/report.md"), "# Accepted report\n");
    }
    writeFileSync(
      path.join(ledger, packagePath, "closeout.md"),
      (artifact ? "## Summary\nDelivered the accepted report.\n" : "## Summary\nCompleted ledger coordination.\n") +
        "## Verification\nArtifact bytes accepted.\n" +
        "## Residual Risk\nNo public implementation delivered.\n" +
        "## Same Mechanism Elsewhere\nBaseline belongs to another task.\n",
    );
    const docs = await cell.run({ kind: "doc-submit", taskId }, holder);
    assert.equal(docs.outcome, "applied", JSON.stringify(docs));
    // The synced closeout is the hand-back; the receipt names the completion command that turns it into a delivery.
    assert.deepEqual(
      ((docs as { next?: readonly { command: string }[] }).next ?? []).map((entry) => entry.command),
      [`ha task complete ${taskId}`],
    );
    await waitForFixturePublication(cell, docs.opId, holder);
    let submitted = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
    for (let attempt = 0; submitted.outcome === "pending" && attempt < 4; attempt += 1) {
      await waitForFixturePublication(cell, submitted.opId, holder);
      submitted = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
    }
    if (publicChange === "ignored") {
      assert.equal(submitted.outcome, "op_rejected", JSON.stringify(submitted));
      assert.equal(submitted.code, "ignored_ledger_delivery");
      assert.match(JSON.stringify(submitted), /Remove ignored ledger paths/u);
      const shown = await cell.run({ kind: "task-show", taskId }, holder),
        snapshot = JSON.parse(String(shown.evidence));
      assert.equal(snapshot.task.status, "active");
      assert.equal(snapshot.executions[0].submission, null);
      assert.equal(git(worker, "rev-parse", "HEAD"), deliveryHead);
      return;
    }
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await waitForFixturePublication(cell, submitted.opId, holder);
    const event = makeTaskEventReader({ repoId, rootDir })
      .read()
      .events.find((entry) => isTaskEvent(entry) && entry.type === "execution_submitted" && entry.taskId === taskId);
    assert.ok(event && isTaskEvent(event) && event.type === "execution_submitted");
    assert.equal(
      event.payload.execution.submission?.commitSha,
      hasPublicDiff || publicChange === "package" ? deliveryHead : null,
    );
    const submitNext = (submitted as { readonly next?: readonly { readonly command?: string }[] }).next ?? [];
    if (event.payload.execution.submission?.commitSha === null)
      assert.doesNotMatch(JSON.stringify(submitNext), /ha task push/u, "an artifact-only cut has no branch to publish");
    else
      assert.match(
        JSON.stringify(submitNext),
        new RegExp(`ha task push ${taskId}`, "u"),
        "a code cut names the publish step that refreshes the PR body's submission-facts",
      );
    assert.equal(git(worker, "rev-parse", "HEAD"), deliveryHead, "submission must not create an empty commit");
    assert.deepEqual(
      event.payload.execution.submission?.deliverables,
      publicChange === "add"
        ? ["delivery.txt"]
        : publicChange === "package"
          ? [`harness/${packagePath}/artifacts/report.md`]
          : [],
    );
    const explainerPath = `${packagePath}/artifacts/explainer.html`;
    assert.deepEqual(
      event.payload.execution.submission?.artifacts?.map(({ path }) => path),
      [explainerPath, ...(artifact ? [`${packagePath}/artifacts/report.md`] : [])],
    );
    assert.deepEqual(
      event.payload.execution.submission?.outputs,
      publicChange === "delete" ? ["Deleted-Production-Paths: foreign.txt"] : [],
    );

    if (!artifact && !hasPublicDiff) {
      // dec_BB2BCE9F995CD3A126E2918734 CH4: no fact quota — the strict cut waits on review, not facts.
      const completed = await cell.run({ kind: "task-complete", taskId, executionId }, holder);
      assert.equal(completed.outcome, "op_rejected", JSON.stringify(completed));
      assert.equal(completed.code, "review_pending");
      assert.doesNotMatch(JSON.stringify(completed), /fact_missing|code_doc_missing/);
      // The standard preset no longer freezes any gate, so the receipt names the empty set instead of
      // the retired code/doc requirement (owner 2026-10-21 B3). A task created before the retirement
      // still reports a frozen code/doc requirement as not_applicable — covered by the kernel test
      // "a frozen code/doc requirement reads not_applicable instead of demanding a witness".
      assert.deepEqual(completed.gateChecks, [{ gate: "none", status: "pass", witnessRef: null }]);
    }
    const fact = await cell.run(
      {
        kind: "fact-record",
        taskId,
        statement: "The public cut matches its submitted manifest.",
        evidenceSource: "test:public-cut",
        confidence: "high",
        memoryClass: "semantic",
        memoryTags: [],
      },
      holder,
    );
    assert.equal(fact.outcome, "applied", JSON.stringify(fact));
    await waitForFixturePublication(cell, fact.opId, holder);
    // dec_BB2BCE9F995CD3A126E2918734 CH4: the daemon anchors the record to the worktree HEAD.
    const recordedFactId = String((fact as { readonly factId?: unknown }).factId);
    assert.match(
      readFileSync(path.join(ledger, "facts", `${recordedFactId}.md`), "utf8"),
      new RegExp(`- Observed commit: ${deliveryHead}`),
    );
    const reviewId = "review-public-cut",
      reportPath = `${packagePath}/artifacts/reports/public-cut.md`;
    mkdirSync(path.join(ledger, packagePath, "artifacts/reports"), { recursive: true });
    writeFileSync(path.join(ledger, reportPath), "# Review\nVerified submission manifest and completion evidence.\n");
    const report = await cell.run({ kind: "doc-submit", paths: [reportPath] }, holder);
    assert.equal(report.outcome, "applied", JSON.stringify(report));
    await waitForFixturePublication(cell, report.opId, holder);
    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Verified delivery cut.",
        evidenceChecked: ["submission manifest"],
        findings: [],
        resolutions: [],
      }),
    );
    const reviewer = withPolicyGroup(
        {
          actor: { principal: { personId: "reviewer" }, executor: { kind: "agent" as const, id: "reviewer" } },
          source: "local" as const,
        },
        "admin",
      ),
      reviewed = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: "review.json" },
        reviewer,
      );
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    await waitForFixturePublication(cell, reviewed.opId, holder);
    const consent = await cell.run({ kind: "task-review-consent", taskId, executionId, reviewId }, holder);
    assert.equal(consent.outcome, "applied", JSON.stringify(consent));
    await waitForFixturePublication(cell, consent.opId, holder);
    const completed = await cell.run({ kind: "task-complete", taskId, executionId }, holder);
    assert.equal(completed.outcome, hasPublicDiff ? "op_rejected" : "applied", JSON.stringify(completed));
    if (hasPublicDiff) assert.equal(completed.code, "delivery_missing");
    else {
      assert.equal(completed.stoppedAt, undefined);
      const shown = await cell.run({ kind: "task-show", taskId }, holder);
      assert.equal(JSON.parse(String(shown.evidence)).task.status, "done");
    }
    const execution = readFileSync(path.join(ledger, packagePath, "executions", `${executionId}.md`), "utf8"),
      section = execution.slice(execution.indexOf("## Deliverables"), execution.indexOf("## Outputs"));
    if (publicChange === "add") assert.match(section, /delivery\.txt/u);
    else if (publicChange === "package") assert.match(section, /artifacts\/report\.md/u);
    else assert.match(section, /- none/u);
    assert.doesNotMatch(section, /foreign\.txt/u);
    console.log(`Observed execution Deliverables:\n${section}`);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
}

test("a real artifact-only task submits without claiming its baseline merge paths", () => submitBaselineTask(true));

test("a closeout-only no-diff task completes after review and consent", () => submitBaselineTask(false));

test("a frozen repository-diff cut containing only its own task package completes after review and consent", () =>
  submitBaselineTask(true, "package"));

test("real task submit rejects ignored ledger commits before freezing a delivery", () =>
  submitBaselineTask(true, "ignored"));

test("an empty public commit cannot force a merge requirement for a no-diff delivery", () =>
  submitBaselineTask(true, "empty-commit"));

test("an added public path still requires merged delivery after review and consent", () =>
  submitBaselineTask(true, "add"));

test("a deletion-only public cut still requires merged delivery after review and consent", () =>
  submitBaselineTask(true, "delete"));

test("a documentation amendment completes with newly accepted artifact paths on its own cut", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-amend-"));
  const ledger = path.join(rootDir, "harness"),
    taskId = "task-doc-amend",
    executionId = "execution-doc-amend";
  initRepo(rootDir);
  mkdirSync(ledger);
  initRepo(ledger);
  const holder = withPolicyGroup(
      { actor: { principal: { personId: "owner" }, executor: null }, source: "local" as const },
      "admin",
    ),
    contributor = withPolicyGroup(
      { actor: { principal: { personId: "author" }, executor: null }, source: "local" as const },
      "contributor",
    );
  const cell = await openBootstrappedRepoCell({
    repoId: workspaceId("doc-amend"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "doc-amend-fixture",
  });
  const run = async (action: Parameters<typeof cell.run>[0], binding = contributor) => {
    let receipt = await cell.run(action, binding);
    for (let attempt = 0; receipt.outcome === "pending" && attempt < 4; attempt++) {
      await waitForFixturePublication(cell, receipt.opId, binding);
      receipt = await cell.run(action, binding);
    }
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    await waitForFixturePublication(cell, receipt.opId, binding);
    return receipt;
  };
  try {
    const created = await run({
      kind: "task-create",
      taskId,
      title: "Amend accepted documentation",
      presetId: "docs-task",
      riskTier: "low",
    });
    const packagePath = String((created as { packagePath?: string }).packagePath);
    await realizeTaskPlanFixture(
      rootDir,
      packagePath,
      (documentPath) => run({ kind: "doc-submit", paths: [documentPath] }),
      "Amend accepted documentation",
    );
    await run({ kind: "task-start", taskId, executionId });
    mkdirSync(path.join(ledger, packagePath, "artifacts"), { recursive: true });
    writeFileSync(path.join(ledger, packagePath, "artifacts/report.md"), "First accepted evidence.\n");
    writeFileSync(
      path.join(ledger, packagePath, "closeout.md"),
      "## Summary\nReviewed documentation and recorded the evidence.\n## Verification\nAccepted reports were read.\n## Residual Risk\nNo product implementation claimed.\n## Same Mechanism Elsewhere\nDocumentation revision must match its paths.\n",
    );
    await run({ kind: "doc-submit", taskId });
    await run({ kind: "task-submit", taskId, executionId });
    writeFileSync(path.join(ledger, packagePath, "artifacts/followup.md"), "Additional accepted evidence.\n");
    await run({ kind: "doc-submit", taskId });
    await run({ kind: "task-submit", taskId, executionId, amend: true });
    const amended = makeTaskEventReader({ repoId: workspaceId("doc-amend"), rootDir })
      .read()
      .events.findLast(
        (event) => isTaskEvent(event) && event.type === "execution_submitted" && event.taskId === taskId,
      );
    assert.ok(amended && isTaskEvent(amended) && amended.type === "execution_submitted");
    const submission = amended.payload.execution.submission!;
    assert.deepEqual(submission.outputs, []);
    assert.ok(submission.deliverables.includes(`${packagePath}/artifacts/followup.md`));
    assert.equal(submission.commitSha, null);
    const reader = makeTaskEventReader({ repoId: workspaceId("doc-amend"), rootDir }),
      reviewCell = {
        store: reader,
        cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      };
    try {
      for (const anchor of submission.artifacts!) {
        const frozen = readSubmissionArtifact(reviewCell, packagePath, anchor.path, anchor.revision, anchor.blobSha256);
        assert.deepEqual(Buffer.from(frozen.body), readFileSync(path.join(ledger, anchor.path)));
      }
    } finally {
      await reader.drain();
    }
    await run({ kind: "task-complete", taskId, executionId }, holder);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});
