// harness-test-tier: integration
// archived-submission-artifact-read:docs-task
// archived-submission-artifact-read:standard-task
// archived-submission-artifact-read:worker-dispatch
// archived-submission-artifact-read:minutes-task
// archived-submission-artifact-read:handoff-task
// archived-submission-artifact-read:deliverable-task
// One reader serves every preset that archives on complete. docs-task is the lifecycle
// proof (auto-archive on the low-risk lightweight profile, and a manual archive on the
// baseline profile). The other presets share that reader; the contract gate requires
// each of their ids to stay beside repo.tasks.submissionArtifacts.read.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { readSubmissionArtifact } from "@harness-anything/application/commands";
import { deriveRelationId, isTaskEvent, sha256Bytes } from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { archivedSubmissionArtifactReadViolations } from "../../../tools/archived-submission-artifact-read-contract.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createRealizedTaskPlanFixture, realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import type { ArtifactsListResult } from "../src/daemon-host/protocol/artifacts-contract.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell.ts";
import { seedBuiltinSchedules } from "../src/daemon-host/schedule-builtin-executor.ts";
import { createArtifactEntityActionCases } from "./archived-submission-artifact-read.cases.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";

// --- Original host: archived-submission-artifact-read.integration.test.ts ---
describe("archived-submission-artifact-read", () => {
  const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const;

  test("every archiveOnComplete preset is named beside the submission artifact read", () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const violations = archivedSubmissionArtifactReadViolations(root);
    assert.deepEqual(violations, [], violations.join("\n"));
  });

  test("a low-risk docs-task reads its submission artifacts after automatic archive", { timeout: 60_000 }, async () => {
    const delivery = await deliverDocsTask("low", "task_archived_auto", "archived-auto");
    try {
      const shown = await showTask(delivery);
      assert.equal(shown.task.status, "done", JSON.stringify(shown.task));
      assert.equal(shown.task.packageDisposition, "archived", JSON.stringify(shown.task));
      await assertFrozenArtifacts(delivery, shown);
    } finally {
      await delivery.cell.close();
      await removeTempRepository(delivery.rootDir);
    }
  });

  test(
    "a manually archived docs-task reads the same submission artifacts from the ledger blob",
    { timeout: 60_000 },
    async () => {
      const delivery = await deliverDocsTask("medium", "task_archived_manual", "archived-manual");
      try {
        const before = await showTask(delivery);
        assert.equal(before.task.packageDisposition ?? "active", "active", JSON.stringify(before.task));
        const archived = await delivery.cell.run(
          {
            kind: "task-archive",
            taskId: delivery.taskId,
            reason: "Owner archived the package after reading the delivery.",
          },
          delivery.binding,
        );
        assert.equal(archived.outcome, "applied", JSON.stringify(archived));
        await settle(delivery.cell, delivery.binding, archived);
        const shown = await showTask(delivery);
        assert.equal(shown.task.packageDisposition, "archived", JSON.stringify(shown.task));
        await assertFrozenArtifacts(delivery, shown);
      } finally {
        await delivery.cell.close();
        await removeTempRepository(delivery.rootDir);
      }
    },
  );

  interface ArtifactBytes {
    readonly name: string;
    readonly bytes: Buffer;
  }

  interface Delivery {
    readonly rootDir: string;
    readonly cell: Awaited<ReturnType<typeof openRepoCell>>;
    readonly binding: ReturnType<typeof withPolicyGroup>;
    readonly taskId: string;
    readonly packagePath: string;
    readonly artifacts: readonly ArtifactBytes[];
  }

  async function deliverDocsTask(riskTier: "low" | "medium", taskId: string, repoKey: string): Promise<Delivery> {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-archived-artifact-")),
      executionId = `exe_${taskId}`,
      repoId = workspaceId(repoKey),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    initRepo(rootDir);
    const cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: taskId });
    const created = await createRealizedTaskPlanFixture(
      rootDir,
      async () => {
        const receipt = await cell.run(
          { kind: "task-create", taskId, title: "Archived artifact read", presetId: "docs-task", riskTier },
          binding,
        );
        await settle(cell, binding, receipt);
        return receipt;
      },
      async (planPath: string) => {
        const receipt = await cell.run({ kind: "doc-submit", paths: [planPath] }, binding);
        await settle(cell, binding, receipt);
        return receipt;
      },
      "Archived artifact read",
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const packagePath = String(created.packagePath).replace(/^harness\//u, "");
    const started = await cell.run({ kind: "task-start", taskId, executionId }, binding);
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    await settle(cell, binding, started);
    const artifacts = [
      { name: "research.md", bytes: Buffer.from("# Research\n\nFrozen delivery.\n", "utf8") },
      { name: "sources.md", bytes: Buffer.from("# Sources\n\nhttps://example.invalid/source\n", "utf8") },
    ];
    const artifactDir = path.join(rootDir, "harness", packagePath, "artifacts");
    mkdirSync(artifactDir, { recursive: true });
    for (const artifact of artifacts) writeFileSync(path.join(artifactDir, artifact.name), artifact.bytes);
    writeFileSync(
      path.join(rootDir, "harness", packagePath, "closeout.md"),
      [
        "## Summary",
        "Delivered the research notes.",
        "## Verification",
        "The archived read returns the accepted bytes.",
        "## Residual Risk",
        "None in this fixture.",
        "## Same Mechanism Elsewhere",
        "The reader is the submission blob, not the working copy.",
        "",
      ].join("\n"),
    );
    const docs = await cell.run({ kind: "doc-submit", taskId }, binding);
    assert.equal(docs.outcome, "applied", JSON.stringify(docs));
    await settle(cell, binding, docs);
    let submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
    for (let attempt = 0; submitted.outcome === "pending" && attempt < 4; attempt += 1) {
      await settle(cell, binding, submitted);
      submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
    }
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await settle(cell, binding, submitted);
    return { rootDir, cell, binding, taskId, packagePath, artifacts };
  }

  async function showTask(delivery: Delivery) {
    const shown = await delivery.cell.run({ kind: "task-show", taskId: delivery.taskId }, delivery.binding);
    return JSON.parse(String(shown.evidence)) as {
      readonly task: { readonly status: string; readonly packageDisposition?: string };
      readonly executions: readonly {
        readonly submission: {
          readonly artifacts?: readonly { readonly path: string; readonly blobSha256: string }[];
        } | null;
      }[];
    };
  }

  function removeWorkingCopy(directory: string): void {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) removeWorkingCopy(target);
      else unlinkSync(target);
    }
  }

  async function assertFrozenArtifacts(delivery: Delivery, shown: Awaited<ReturnType<typeof showTask>>): Promise<void> {
    removeWorkingCopy(path.join(delivery.rootDir, "harness", delivery.packagePath, "artifacts"));
    const read = (await delivery.cell.read("repo.tasks.submissionArtifacts.read", { taskId: delivery.taskId })) as {
      readonly ok: true;
      readonly schema: string;
      readonly packageDisposition: string;
      readonly artifacts: readonly {
        readonly path: string;
        readonly blobSha256: string;
        readonly body: string;
        readonly encoding: string;
      }[];
    };
    assert.equal(read.schema, "task-submission-artifacts/v1");
    assert.equal(read.packageDisposition, "archived");
    for (const artifact of delivery.artifacts) {
      const row = read.artifacts.find((candidate) => candidate.path === `artifacts/${artifact.name}`);
      assert.ok(row, artifact.name);
      assert.equal(row.encoding, "utf8");
      assert.equal(row.blobSha256, sha256Bytes(artifact.bytes));
      assert.equal(row.body, artifact.bytes.toString("utf8"));
      const anchor = shown.executions
        .flatMap((execution) => execution.submission?.artifacts ?? [])
        .find((candidate) => candidate.path.endsWith(`artifacts/${artifact.name}`));
      assert.equal(row.blobSha256, anchor?.blobSha256, artifact.name);
    }
    const one = (await delivery.cell.read("repo.tasks.submissionArtifacts.read", {
      taskId: delivery.taskId,
      path: "artifacts/research.md",
    })) as { readonly artifacts: readonly { readonly path: string }[] };
    assert.deepEqual(
      one.artifacts.map((artifact) => artifact.path),
      ["artifacts/research.md"],
    );
  }

  async function settle(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    binding: ReturnType<typeof withPolicyGroup>,
    receipt: { readonly opId?: unknown; readonly steps?: unknown },
  ): Promise<void> {
    await settleProjection(cell, binding, receipt.opId);
    if (!Array.isArray(receipt.steps)) return;
    for (const step of receipt.steps) {
      if (step && typeof step === "object" && "opId" in step) await settleProjection(cell, binding, step.opId);
    }
  }

  /** The read uses the applied projection. An auto-archive drops the worktree, so git/worktree
   * visibility is not the predicate this fixture waits on. */
  async function settleProjection(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    binding: ReturnType<typeof withPolicyGroup>,
    opId: unknown,
  ): Promise<void> {
    // A noop id is the applied receipt for a cut that did not open a publication. receipt-show
    // never marks that id projection_visible.
    if (typeof opId !== "string" || opId.length === 0 || opId.startsWith("noop:")) return;
    const shown = await cell.run(
      { kind: "receipt-show", opId, waitFor: ["projection_visible"], timeoutMs: 15_000 },
      binding,
    );
    assert.equal(shown.wait?.state, "satisfied", JSON.stringify(shown));
  }
});
// --- Consolidated from artifact-only-submit.integration.test.ts ---
describe("artifact-only-submit", () => {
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
        assert.doesNotMatch(
          JSON.stringify(submitNext),
          /ha task push/u,
          "an artifact-only cut has no branch to publish",
        );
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
          const frozen = readSubmissionArtifact(
            reviewCell,
            packagePath,
            anchor.path,
            anchor.revision,
            anchor.blobSha256,
          );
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
});
// --- Consolidated from artifact-relation-endpoint.integration.test.ts ---
describe("artifact-relation-endpoint", () => {
  const kind = "entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94",
    externalIssueKind = "entity-kind/KND-2a6d1b8f0c4e5d7b9f3a1c2e4d6b8f05",
    binding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-artifact-relation" },
          executor: { kind: "agent" as const, id: "artifact-relation-edge" },
        },
        source: "local" as const,
        sourceNodeId: "node-artifact-relation",
      },
      "contributor",
    );

  test("A vertical artifact entity is a relation endpoint for its declared triple only", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-relation-")),
      repoId = workspaceId("artifact-relation");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "artifact-relation-center",
        now: monotonicClock(),
      });
      const imported = await cell.run(
        {
          kind: "entity-import",
          entityKind: kind,
          locator: "/Users/example/ZeYu-AI-Brain/meeting-minutes.md",
          locatorKind: "local-path",
          mode: "reference",
          contentVersion: "sha256:declared-meeting-version",
          expectedVersion: 0,
        },
        binding,
      );
      assert.equal(imported.outcome, "applied", JSON.stringify(imported));
      const importEvidence = receiptJson(imported) as {
          readonly mode: string;
          readonly contentState: string;
          readonly message: string;
          readonly preview: { readonly entityId: string };
        },
        entityId = importEvidence.preview.entityId,
        entityRef = `${kind}/${entityId}`;
      assert.equal(importEvidence.mode, "reference");
      assert.equal(importEvidence.contentState, "unobserved");
      assert.equal(importEvidence.message, "Reference registered; content not fetched.");
      assert.equal(imported.proof?.worktreeVisible, false);

      const listed = await cell.run({ kind: "entity-list", entityKind: kind }, binding),
        entities = (JSON.parse(String(listed.evidence)) as { readonly entities: readonly { readonly id: string }[] })
          .entities;
      assert.equal(listed.outcome, "applied", JSON.stringify(listed));
      assert.deepEqual(
        entities.map(({ id }) => id),
        [entityId],
      );

      const proposed = await cell.run(proposal("Artifact relation endpoint"), binding),
        decisionId = String(receiptJson(proposed).decisionId);
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));

      const declared = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: entityRef,
          targetRef: `decision/${decisionId}`,
          relationType: "relates",
          rationale: "The architecture decision record relates to the decision it records.",
          expectedVersion: 0,
        },
        binding,
      );
      assert.equal(declared.outcome, "applied", JSON.stringify(declared));

      const reversed = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: `decision/${decisionId}`,
          targetRef: entityRef,
          relationType: "relates",
          rationale: "The declared artifact direction must be discoverable.",
          expectedVersion: 0,
        },
        binding,
      );
      assert.equal(reversed.code, "relation_direction_invalid", JSON.stringify(reversed));
      assert.match(JSON.stringify(reversed.diagnostic), /next: ha relation relate --source-ref/u);

      const invalidTarget = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: `decision/${decisionId}`,
          targetRef: entityRef,
          relationType: "refines",
          rationale: "Decision refines accepts a Decision target only.",
          expectedVersion: 0,
        },
        binding,
      );
      assert.equal(invalidTarget.code, "relation_target_kind_invalid", JSON.stringify(invalidTarget));
      assert.match(JSON.stringify(invalidTarget.diagnostic), /decision --refines-->.*decision/u);

      const undeclared = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: entityRef,
          targetRef: `decision/${decisionId}`,
          relationType: "derives",
          rationale: "An undeclared triple must be refused by the direction registry.",
          expectedVersion: 0,
        },
        binding,
      );
      assert.equal(undeclared.outcome, "op_rejected", JSON.stringify(undeclared));
      assert.equal(undeclared.code, "relation_triple_undeclared", JSON.stringify(undeclared));

      assert.deepEqual(JSON.parse(JSON.stringify(undeclared)).diagnostic.allowedTriples, [
        { sourceKind: kind, type: "relates", targetKind: "decision" },
      ]);
      assert.equal(reversed.diagnostic?.kind, "validation");
      assert.equal("allowedTriples" in (reversed.diagnostic ?? {}), false);
      assert.equal("allowedTriples" in (invalidTarget.diagnostic ?? {}), false);

      const related = await cell.run({ kind: "relation-list", entity: entityRef }, binding),
        relatedRows = (
          JSON.parse(String(related.evidence)) as {
            readonly rows: readonly {
              readonly sourceRef: string;
              readonly targetRef: string;
              readonly state: string;
            }[];
          }
        ).rows;
      assert.equal(related.outcome, "applied", JSON.stringify(related));
      assert.deepEqual(
        relatedRows.map(({ sourceRef, targetRef, state }) => ({ sourceRef, targetRef, state })),
        [{ sourceRef: entityRef, targetRef: `decision/${decisionId}`, state: "active" }],
      );

      await cell.close();
      cell = undefined;
      const relationId = deriveRelationId({
          source: entityRef,
          target: `decision/${decisionId}`,
          type: "relates",
          direction: "directed",
        }),
        rebuildStore = makeTaskEventReader({ repoId, rootDir }),
        rebuilt = makeTaskProjection({ rootDir, eventStore: rebuildStore, now: () => "2026-09-04T00:01:00.000Z" });
      try {
        rebuilt.rebuild();
        const edge = rebuilt.readRelationEdge(relationId),
          record = rebuilt.getEntity(kind, entityId);
        assert.equal(edge?.sourceRef, entityRef, "the artifact edge must survive a cold rebuild");
        assert.equal(edge?.state, "active");
        assert.equal(record?.value.locator.kind, "local-path");
        assert.equal(record?.value.contentVersion, null);
        assert.equal(record?.value.observationMode, "reference");
        assert.equal(record?.value.contentState, "unobserved");
        assert.equal(record?.value.declaredContentVersion, "sha256:declared-meeting-version");
        assert.equal(record?.value.source.includes("node-artifact-relation"), true);
      } finally {
        rebuilt.close();
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("URL, local-path, and local-kb references are queryable and relate to Work", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-reference-relations-")),
      repoId = workspaceId("artifact-reference-relations");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "artifact-reference-center",
        now: monotonicClock(),
      });
      const workId = "task-reference-work",
        work = await cell.run({ kind: "task-create", taskId: workId, title: "External documents Work" }, binding);
      assert.equal(work.outcome, "applied", JSON.stringify(work));

      const otherEdge = withPolicyGroup(
        {
          actor: binding.actor,
          source: "local" as const,
          sourceNodeId: "node-artifact-reference-second-edge",
        },
        "contributor",
      );
      const missingMode = await cell.run(
        {
          kind: "entity-import",
          entityKind: externalIssueKind,
          locator: "https://feishu.example/docs/meeting?id=42",
          locatorKind: "url",
          expectedVersion: 0,
        },
        binding,
      );
      assert.equal(missingMode.code, "invalid_command", JSON.stringify(missingMode));
      assert.match(JSON.stringify(missingMode), /Choose an explicit import mode/u);
      assert.match(JSON.stringify(missingMode), /--mode reference --expected-version 0/u);
      assert.match(JSON.stringify(missingMode), /--mode snapshot --expected-version 0/u);

      const urlRequest = {
          kind: "entity-import",
          entityKind: externalIssueKind,
          locator: "https://feishu.example/docs/meeting?id=42",
          locatorKind: "url",
          mode: "reference",
          contentVersion: "revision-42",
          expectedVersion: 0,
        },
        [urlFirst, urlRetry] = await Promise.all([cell.run(urlRequest, binding), cell.run(urlRequest, otherEdge)]);
      assert.deepEqual(
        [urlFirst.outcome, urlRetry.outcome].sort(),
        ["applied", "no_changes"],
        JSON.stringify({ urlFirst, urlRetry }),
      );
      assert.equal(urlFirst.opId, urlRetry.opId);
      assert.equal(urlFirst.entityId, urlRetry.entityId);
      const changedVersion = await cell.run({ ...urlRequest, contentVersion: "revision-43" }, otherEdge);
      assert.equal(changedVersion.code, "revision_conflict", JSON.stringify(changedVersion));
      const urlReceipt = urlFirst.outcome === "applied" ? urlFirst : urlRetry;
      t.diagnostic(`sample-reference-receipt=${JSON.stringify(urlReceipt)}`);

      const references = [
        urlReceipt,
        await cell.run(
          {
            kind: "entity-import",
            entityKind: externalIssueKind,
            locator: "/Users/example/ZeYu-AI-Brain/meeting-minutes.md",
            locatorKind: "local-path",
            mode: "reference",
            contentVersion: "sha256:brain-version-42",
            expectedVersion: 0,
          },
          binding,
        ),
        await cell.run(
          {
            kind: "entity-import",
            entityKind: externalIssueKind,
            locator: "local-kb:brain:minutes/2026-10-28",
            locatorKind: "external-key",
            mode: "reference",
            expectedVersion: 0,
          },
          binding,
        ),
      ];
      const entityIds = references.map((receipt) => {
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        assert.equal(receipt.proof?.worktreeVisible, false);
        return String(receipt.entityId);
      });
      assert.equal(new Set(entityIds).size, 3);

      const listed = await cell.run({ kind: "entity-list", entityKind: externalIssueKind }, binding),
        entities = (JSON.parse(String(listed.evidence)) as { readonly entities: readonly { readonly id: string }[] })
          .entities;
      assert.equal(listed.outcome, "applied", JSON.stringify(listed));
      assert.deepEqual(entities.map(({ id }) => id).sort(), [...entityIds].sort());

      for (const entityId of entityIds) {
        const entityRef = `${externalIssueKind}/${entityId}`,
          related = await cell.run(
            {
              kind: "relation-relate",
              sourceRef: entityRef,
              targetRef: `task/${workId}`,
              relationType: "relates",
              rationale: "The external source supports this Work.",
              expectedVersion: 0,
            },
            binding,
          );
        assert.equal(related.outcome, "applied", JSON.stringify(related));
        const relationList = await cell.run({ kind: "relation-list", entity: entityRef }, binding),
          rows = (
            JSON.parse(String(relationList.evidence)) as {
              readonly rows: readonly {
                readonly sourceRef: string;
                readonly targetRef: string;
                readonly state: string;
              }[];
            }
          ).rows;
        assert.equal(relationList.outcome, "applied", JSON.stringify(relationList));
        assert.deepEqual(
          rows.map(({ sourceRef, targetRef, state }) => ({ sourceRef, targetRef, state })),
          [{ sourceRef: entityRef, targetRef: `task/${workId}`, state: "active" }],
        );
      }

      await cell.close();
      cell = undefined;
      const rebuildStore = makeTaskEventReader({ repoId, rootDir }),
        rebuilt = makeTaskProjection({ rootDir, eventStore: rebuildStore, now: () => "2026-09-04T00:02:00.000Z" });
      try {
        rebuilt.rebuild();
        for (const entityId of entityIds) {
          const record = rebuilt.getEntity(externalIssueKind, entityId);
          assert.equal(record?.value.observationMode, "reference");
          assert.equal(record?.value.contentState, "unobserved");
          assert.equal(record?.value.contentVersion, null);
        }
      } finally {
        rebuilt.close();
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  function proposal(title: string) {
    return {
      kind: "decision-propose",
      body: "# Artifact relation endpoint\n\n## 背景\n\nArtifacts need canonical graph relationships.\n\n## 权衡\n\nCompare the registry with special-case parsing.\n\n## 结论\n\nUse the compiled direction registry.\n",
      jsonInput: JSON.stringify({
        title,
        question: "Should artifact entities be relation endpoints?",
        riskTier: "medium",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Yes, through the compiled direction registry" }],
        rejected: [{ id: "RJ1", text: "Special-case artifact refs", whyNot: "It forks ref parsing" }],
        claims: [{ id: "C1", text: "The record documents this decision.", loadBearing: true }],
        fulfillments: [],
      }),
    } as const;
  }
  function receiptJson(receipt: { readonly evidence?: string }): Record<string, unknown> {
    return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
  }
  function monotonicClock(): () => string {
    let second = 0;
    return () => `2026-09-04T00:00:${String(second++).padStart(2, "0")}.000Z`;
  }
  function initRepo(rootDir: string): void {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Artifact Relation Test");
    git(rootDir, "config", "user.email", "artifact-relation@example.invalid");
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(
      path.join(rootDir, "harness/harness.yaml"),
      "layout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    git(rootDir, "add", ".");
    git(rootDir, "commit", "-qm", "base");
  }
  function git(rootDir: string, ...args: string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" });
  }
});
// --- Consolidated from artifacts-gui-read.integration.test.ts ---
describe("artifacts-gui-read", () => {
  const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const;

  test("repo.artifacts.list joins the ledger timeline across task packages", { timeout: 60_000 }, async () => {
    const repoId = "artifacts-gui-read";
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${repoId}-`));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(rootDir),
      ownerId: `daemon-${repoId}`,
    });
    const binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" }, "admin");
    try {
      const created = (await cell.run(
        { kind: "task-create", taskId: "task-artifact", title: "Artifacts" },
        binding,
      )) as {
        readonly outcome: string;
        readonly opId: string;
        readonly packagePath?: string;
      };
      assert.equal(created.outcome, "applied");
      const packagePath = String(created.packagePath);
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task-artifact", executionId: "execution-artifact" }, binding))
          .outcome,
        "applied",
      );
      // 台账侧:task-artifact-add 走真实 doc 事件(destination 自动落 artifacts/)。
      writeFileSync(path.join(rootDir, "weathering.html"), "<h1>Weathering escalation</h1>\n");
      writeFileSync(path.join(rootDir, "report.md"), "# Report\n\nMission report.\n");
      // 一份真实的二进制产物:UTF-8 解不开,只能按原始字节走 raw 策略。
      const pdf = Buffer.concat([
        Buffer.from("%PDF-1.7\n"),
        Buffer.from([0xff, 0xd8, 0x00, 0x80]),
        Buffer.from("\n%%EOF"),
      ]);
      writeFileSync(path.join(rootDir, "dossier.pdf"), pdf);
      const sources: Readonly<Record<string, string>> = {
        "reports/weathering-escalation-decisions.html": "weathering.html",
        "reports/report.md": "report.md",
        "reports/dossier.pdf": "dossier.pdf",
      };
      for (const destination of Object.keys(sources)) {
        const source = sources[destination]!;
        const added = await cell.run(
          { kind: "task-artifact-add", taskId: "task-artifact", source, destination },
          binding,
        );
        assert.equal(added.outcome, "applied", JSON.stringify(added));
        await waitForFixturePublication(cell, added.opId, binding);
      }
      // 工作树侧:从未 doc-sync 的产物(mtime 来源)+ 非 artifacts/ 目录的 html(阴性)。
      const packageDir = path.join(rootDir, "harness", packagePath);
      writeFileSync(path.join(packageDir, "artifacts", "unsynced.html"), "<p>draft</p>\n");
      // 表格产物:媒体类型按扩展名判定,字节内容不影响分类。
      writeFileSync(path.join(packageDir, "artifacts", "unsynced-table.xlsx"), Buffer.from("PK-spreadsheet-bytes"));
      writeFileSync(path.join(packageDir, "artifacts", "unsynced-macro.xlsm"), Buffer.from("PK-macro-bytes"));
      mkdirSync(path.join(packageDir, "docs"), { recursive: true });
      writeFileSync(path.join(packageDir, "docs", "not-an-artifact.html"), "<p>no</p>\n");

      const list = async (payload: Readonly<Record<string, unknown>> = {}): Promise<ArtifactsListResult> =>
        parseDaemonReadResult("repo.artifacts.list", await cell.read("repo.artifacts.list", payload));

      const html = await list();
      assert.equal(html.ok, true);
      assert.equal(html.kind, "html");
      assert.equal(html.repoId, workspaceId(repoId));
      assert.deepEqual(html.counts, { html: 2, md: 1, raw: 1 });
      // 两个文件都产自本测试的"现在",先后取决于毫秒级时钟,断言集合而非顺序。
      const htmlPaths = [...html.artifacts.map((row) => row.path)].sort();
      assert.deepEqual(htmlPaths, [
        "artifacts/explainer.html",
        "artifacts/reports/weathering-escalation-decisions.html",
      ]);
      const committed = html.artifacts.find(
        (row) => row.path === "artifacts/reports/weathering-escalation-decisions.html",
      )!;
      assert.equal(committed.taskId, "task-artifact");
      assert.equal(committed.taskTitle, "Artifacts");
      assert.equal(committed.packagePath, packagePath);
      assert.equal(committed.timeSource, "ledger");
      assert.match(committed.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
      // 时间线只认台账产出:从未 doc-sync 的工作树草稿不在其中(按任务查看文件仍走 documents.list)。
      assert.ok(
        !htmlPaths.includes("artifacts/unsynced.html"),
        "an uncommitted worktree draft is not a ledger artifact",
      );
      // 时间线整体按时间倒序。
      for (let index = 1; index < html.artifacts.length; index += 1)
        assert.ok(html.artifacts[index - 1]!.time >= html.artifacts[index]!.time, "timeline must be time-desc");
      // 非 artifacts/ 目录的 html 不得混入时间线。
      assert.ok(!htmlPaths.some((value) => value.includes("docs/")));

      // Follow the actual RepoCell read contract to its authoritative terminal receipt.
      const pagedPaths: string[] = [];
      let cursor: string | undefined;
      for (let index = 0; index < html.artifacts.length; index += 1) {
        const page = await list({ limit: 1, ...(cursor ? { cursor } : {}) });
        assert.equal(page.artifacts.length, 1);
        assert.deepEqual(page.counts, html.counts);
        assert.equal(page.page.cursor, cursor ?? null);
        pagedPaths.push(page.artifacts[0]!.path);
        if (index === html.artifacts.length - 1) assert.equal(page.page.nextCursor, null);
        else assert.equal(typeof page.page.nextCursor, "string");
        cursor = page.page.nextCursor ?? undefined;
      }
      assert.deepEqual(
        pagedPaths,
        html.artifacts.map(({ path }) => path),
      );
      await assert.rejects(list({ cursor: "not-a-cursor" }), { code: "invalid_command" });

      const markdown = await list({ kind: "md" });
      assert.equal(markdown.kind, "md");
      assert.deepEqual(
        markdown.artifacts.map((row) => row.path),
        ["artifacts/reports/report.md"],
      );
      assert.equal(markdown.artifacts[0]!.timeSource, "ledger");
      assert.equal(markdown.artifacts[0]!.taskId, "task-artifact");

      // raw 面:这条行以前根本不存在,时间线只认 html/md,已入账的 PDF 是不可见的。
      const raw = await list({ kind: "raw" });
      assert.equal(raw.kind, "raw");
      assert.deepEqual(
        raw.artifacts.map((row) => row.path),
        ["artifacts/reports/dossier.pdf"],
        "uncommitted raw drafts stay out of the ledger timeline",
      );
      const dossier = raw.artifacts.find((row) => row.path === "artifacts/reports/dossier.pdf")!;
      assert.equal(dossier.mediaType, "application/pdf");
      assert.equal(dossier.sizeBytes, pdf.byteLength);
      assert.equal(dossier.taskId, "task-artifact");
      assert.equal(dossier.packagePath, packagePath);
      assert.equal(dossier.timeSource, "ledger", "an accepted raw artifact carries ledger time, not mtime");
      // 阴性:二进制行不得漏进文本面。
      assert.ok(!html.artifacts.some((row) => row.path.endsWith(".pdf")));
      assert.ok(!markdown.artifacts.some((row) => row.path.endsWith(".pdf")));
      // 行上的字节数与媒体类型是真的:与 document.read 的同一份内容对象一致。
      const read = (await cell.read("repo.tasks.document.read", {
        taskId: "task-artifact",
        path: "artifacts/reports/dossier.pdf",
      })) as { readonly contentKind: string; readonly size: number | null; readonly mediaType: string | null };
      assert.equal(read.contentKind, "binary");
      assert.equal(read.size, dossier.sizeBytes);
      assert.equal(read.mediaType, dossier.mediaType);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  function initRepo(rootDir: string): void {
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "Artifacts GUI Test");
    git(rootDir, "config", "user.email", "artifacts-gui@example.invalid");
    git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
  }

  function git(rootDir: string, ...args: string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
});

// --- Consolidated from artifact-entity-action.integration.test.ts ---
describe("artifact-entity-action", () => {
  const cases = createArtifactEntityActionCases();
  test("owned-content size admission avoids reading oversized objects", cases.case0);
  test("distill claim streaming preserves first nonblank lines across UTF-8 chunk boundaries", cases.case1);
  test("Artifact import is dry-run safe, edge-idempotent, fenced, and cold-rebuildable", cases.case2);
  test("a snapshot can become a reference and reference entities support fenced update and delete", cases.case3);
  test("URL source resolution does not block a concurrent repository write", { timeout: 30_000 }, cases.case4);
  test("URL source resolution times out when response body never completes", cases.case5);
  test("URL source resolution completes while seven writers keep the repository queue busy", cases.case6);
  test("Directory artifact import fingerprints files, replays unchanged content, and records missing", cases.case7);
  test("Artifact import publishes original bytes to Git and the worktree independently of the source", cases.case8);
  test("Artifact import owns empty and non-text files across a directory source", cases.case9);
});
