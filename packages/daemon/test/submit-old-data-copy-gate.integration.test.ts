// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import { readSubmissionArtifact } from "@harness-anything/application/commands";
import { isTaskEvent, upsertCloseoutSubmissionFacts } from "@harness-anything/kernel";
import { CLOSEOUT_FACTS_END, CLOSEOUT_FACTS_START } from "@harness-anything/kernel/internal/domain/submission-facts.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizedTaskPlan, realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell.ts";
import { seedBuiltinSchedules } from "../src/daemon-host/schedule-builtin-executor.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { runWorktreeSetup, taskWorktreeDocumentBase } from "../src/daemon-host/worktree-setup.ts";
import { createMultiVendorHarness, latestReviewerDispatchFor } from "./fixtures/reviewer-cross-vendor-lru.ts";
import { definition, initIngressRepo, installation, spawnCli } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { registerBootstrappedDaemonRepo, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { git, initRepo, writeCloseout, writeSettingsFixture } from "./review-independence.fixtures.ts";
import {
  createReceiptNoWriteSettlementCases,
  createReportSizeLimitCases,
  createVerificationReceiptWitnessCases,
} from "./submit-old-data-copy-gate.cases.ts";
import { git as surfaceGit, initRepo as surfaceInitRepo } from "./task-surface.fixtures.ts";

// --- Original host: submit-old-data-copy-gate.integration.test.ts ---
describe("submit-old-data-copy-gate", () => {
  const migrationFile = "packages/storage/src/store/schema.ts",
    schemaFormatFile = "packages/storage/src/projection/projection-schema.ts",
    receiptTarget = (packagePath: string) =>
      `${packagePath}/artifacts/old-data-copy-evidence/old-data-copy-evidence-receipt.json`,
    commandFor = (packagePath: string, tier: "golden" | "full" = "golden") =>
      `node tools/old-data-copy-evidence.mjs --tier ${tier} --build . --out harness/${packagePath}/artifacts/old-data-copy-evidence`;

  /** One real cell, one real task package: the receipt is written into the bound package and
   *  accepted by the same `ha task submit` doc sync the reviewer later reads. */
  async function fixture(t: TestContext, options: { readonly pathReviewers: boolean; readonly changedPath: string }) {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-old-data-copy-submit-")),
      repoId = "old-data-copy-gate",
      taskId = "task-old-data-copy-gate",
      executionId = "exec-old-data-copy-gate";
    const opened: { cell?: RepoCell } = {};
    t.after(async () => {
      await opened.cell?.close();
      removeTempRepository(rootDir);
    });
    initRepo(rootDir);
    writeSettingsFixture(rootDir, "strict");
    if (options.pathReviewers) {
      const settingsPath = path.join(rootDir, "harness", "harness.yaml");
      writeFileSync(
        settingsPath,
        readFileSync(settingsPath, "utf8").replace(
          "  scaffolds:",
          "  review:\n    pathReviewers:\n      - data-migration packages/storage/src/store/\n      - data-migration packages/storage/src/projection/\n  scaffolds:",
        ),
      );
      git(rootDir, "add", "harness/harness.yaml");
      git(rootDir, "commit", "--quiet", "-m", "settings fixture path reviewer");
    }
    const cell = (opened.cell = await openGoldenBootstrappedRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(rootDir),
      ownerId: "daemon-test",
    }));
    const owner = withPolicyGroup(
        withPolicyGroup(
          { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" as const },
          "maintainer",
        ),
        "contributor",
      ),
      created = await cell.run(
        { kind: "task-create", taskId, title: "Old-data copy gate", presetId: "standard-task" },
        owner,
      );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, owner);
    const packagePath = String((created as { readonly packagePath?: unknown }).packagePath);
    await realizeTaskPlanFixture(rootDir, packagePath, async (planPath) => {
      const receipt = await cell.run({ kind: "doc-submit", paths: [planPath] }, owner);
      await waitForFixturePublication(cell, receipt.opId, owner);
      return receipt;
    });
    const started = await cell.run({ kind: "task-start", taskId, executionId }, owner);
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    await waitForFixturePublication(cell, started.opId, owner);
    // The delivery belongs to the task's bound worktree, exactly where a worker commits it.
    const deliveryRoot = path.join(rootDir, ".worktrees", taskId),
      workRoot = existsSync(deliveryRoot) ? deliveryRoot : rootDir,
      baseline = git(workRoot, "rev-parse", "HEAD");
    await cell.settlePendingMaterialization("delivery after execution start");
    mkdirSync(path.dirname(path.join(workRoot, options.changedPath)), { recursive: true });
    writeFileSync(path.join(workRoot, options.changedPath), "export const delivered = 1;\n");
    git(workRoot, "add", options.changedPath);
    git(workRoot, "commit", "--quiet", "-m", "delivery");
    const cut = git(workRoot, "rev-parse", "HEAD");
    writeCloseout(rootDir, packagePath);
    const submit = () => cell.run({ kind: "task-submit", taskId, executionId, commitSha: cut }, owner);
    const writeReceipt = async (headCommit: string, overrides: Record<string, unknown> = {}) => {
      await cell.settlePendingMaterialization("old-data-copy receipt git commit");
      const target = path.join(rootDir, "harness", receiptTarget(packagePath));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(
        target,
        JSON.stringify({
          schema: "old-data-copy-evidence/v1",
          at: "2026-11-08T00:00:00.000Z",
          ok: true,
          build: { headCommit },
          attach: { outcome: "terminal-record", record: { event: "repo_attach_completed" } },
          failures: [],
          ...overrides,
        }),
      );
    };
    return { cell, owner, packagePath, baseline, cut, submit, writeReceipt, taskId, executionId };
  }

  function refusal(receipt: Record<string, unknown>) {
    assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
    assert.equal(receipt.code, "document_invalid", JSON.stringify(receipt));
    return String(receipt.rejectionExplanation);
  }

  test("a migration-surface cut submits only with an old-data-copy receipt bound to that cut", async (t) => {
    const { cell, owner, packagePath, baseline, cut, submit, writeReceipt, taskId, executionId } = await fixture(t, {
      pathReviewers: true,
      changedPath: migrationFile,
    });
    const missing = refusal(await submit());
    assert.match(missing, /touches the data-migration review surface/u);
    assert.ok(missing.includes(`harness/${receiptTarget(packagePath)}`), missing);
    assert.ok(missing.includes(commandFor(packagePath)), "the refusal carries the exact command to run");

    await writeReceipt(baseline);
    const stale = refusal(await submit());
    assert.match(stale, new RegExp(`is bound to cut ${baseline}, not the submitted cut ${cut}`, "u"));

    await writeReceipt(cut, { tier: "golden" });
    const applied = await submit();
    assert.equal(applied.outcome, "applied", JSON.stringify(applied));
    const shown = await cell.run({ kind: "task-show", taskId }, owner),
      evidence = JSON.parse(String(shown.evidence)) as {
        readonly executions: readonly {
          readonly executionId: string;
          readonly submission: { readonly commitSha: string; readonly artifacts?: readonly { path: string }[] } | null;
        }[];
      },
      submission = evidence.executions.find((execution) => execution.executionId === executionId)?.submission;
    assert.equal(submission?.commitSha, cut);
    assert.ok(
      submission?.artifacts?.some(({ path }) => path === receiptTarget(packagePath)),
      "the accepted receipt is part of the frozen cut, so later reads bind the same bytes",
    );
  });

  test("a cut that misses the data-migration lane submits without a receipt", async (t) => {
    const { cell, owner, submit, cut, taskId, executionId } = await fixture(t, {
      pathReviewers: true,
      changedPath: "src/plain.ts",
    });
    const applied = await submit();
    assert.equal(applied.outcome, "applied", JSON.stringify(applied));
    const shown = await cell.run({ kind: "task-show", taskId }, owner),
      evidence = JSON.parse(String(shown.evidence)) as {
        readonly executions: readonly {
          readonly executionId: string;
          readonly submission: { readonly commitSha: string } | null;
        }[];
      };
    assert.equal(
      evidence.executions.find((execution) => execution.executionId === executionId)?.submission?.commitSha,
      cut,
    );
  });

  test("a schema-format-changing cut refuses a golden receipt and accepts a full receipt", async (t) => {
    const { packagePath, cut, submit, writeReceipt } = await fixture(t, {
      pathReviewers: true,
      changedPath: schemaFormatFile,
    });
    const missing = refusal(await submit());
    assert.ok(missing.includes(commandFor(packagePath, "full")), missing);

    await writeReceipt(cut, { tier: "golden" });
    const tooWeak = refusal(await submit());
    assert.match(tooWeak, /is tier "golden".*requires tier "full"/u);
    assert.ok(tooWeak.includes(commandFor(packagePath, "full")), tooWeak);

    await writeReceipt(cut, { tier: "full" });
    const applied = await submit();
    assert.equal(applied.outcome, "applied", JSON.stringify(applied));
  });

  // --- Consolidated from submit-task-worktree-documents.integration.test.ts ---

  test("task submit refreshes worker artifacts and carries new worktree artifacts", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-submit-worktree-docs-")),
      ledger = path.join(rootDir, "harness"),
      taskId = "task-submit-doc-carry",
      executionId = "execution-submit-doc-carry",
      repoId = workspaceId("submit-doc-carry"),
      holder = withPolicyGroup(
        {
          actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker" } },
          source: "local" as const,
        },
        "admin",
      );
    surfaceInitRepo(rootDir);
    surfaceGit(rootDir, "branch", "-M", "main");
    writeFileSync(path.join(rootDir, ".gitignore"), "harness/\nledger-data/\n.harness/\n.worktrees/\nnode_modules/\n");
    mkdirSync(path.join(rootDir, "tools"), { recursive: true });
    mkdirSync(path.join(rootDir, "node_modules"));
    const prettierBin = createRequire(import.meta.url).resolve("prettier/bin/prettier.cjs");
    symlinkSync(path.dirname(path.dirname(prettierBin)), path.join(rootDir, "node_modules", "prettier"), "junction");
    writeFileSync(
      path.join(rootDir, "tools", "task-submit-preflight.json"),
      JSON.stringify({
        schema: "task-submit-preflight/v1",
        format: { script: "tools/check-format.mjs", files: ["src/**/*.ts"] },
      }),
    );
    copyFileSync(
      new URL("../../../tools/check-format.mjs", import.meta.url),
      path.join(rootDir, "tools", "check-format.mjs"),
    );
    surfaceGit(rootDir, "add", ".gitignore", "tools/check-format.mjs", "tools/task-submit-preflight.json");
    surfaceGit(rootDir, "commit", "-qm", "test: fixture exclusions");
    mkdirSync(ledger);
    surfaceInitRepo(ledger);
    writeFileSync(path.join(ledger, "harness.yaml"), "settings:\n  closeout:\n    profile: strict\n");
    const cell = await openGoldenBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "submit-worktree-docs-fixture",
    });
    try {
      await seedBuiltinSchedules({ cell, binding: holder });
      const created = await cell.run({ kind: "task-create", taskId, title: "Submit worktree documents" }, holder);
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
        "Submit worktree documents",
      );
      const artifactPath = `${packagePath}/artifacts/worker-generated.md`,
        canonicalArtifact = path.join(ledger, artifactPath),
        originalArtifactBody = "# Existing worker artifact\n";
      mkdirSync(path.dirname(canonicalArtifact), { recursive: true });
      writeFileSync(canonicalArtifact, originalArtifactBody);
      const existingArtifact = await cell.run({ kind: "doc-submit", paths: [artifactPath] }, holder);
      assert.equal(existingArtifact.outcome, "applied", JSON.stringify(existingArtifact));
      await waitForFixturePublication(cell, existingArtifact.opId, holder);

      writeFileSync(
        path.join(ledger, packagePath, "closeout.md"),
        "## Summary\nThe task worktree artifact is submitted with the repository cut.\n" +
          "## Verification\nThe integration fixture inspected the durable submission event.\n" +
          "## Residual Risk\nNo additional risk in this fixture.\n" +
          "## Same Mechanism Elsewhere\nNew task-package files must cross the same document acceptance path.\n",
      );
      const closeout = await cell.run({ kind: "doc-submit", taskId }, holder);
      assert.equal(closeout.outcome, "applied", JSON.stringify(closeout));
      await waitForFixturePublication(cell, closeout.opId, holder);

      const started = await cell.run({ kind: "task-start", taskId, executionId }, holder);
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await waitForFixturePublication(cell, started.opId, holder);
      const worker = path.join(rootDir, ".worktrees", taskId),
        workerArtifact = path.join(worker, "harness", artifactPath),
        newArtifactPath = `${packagePath}/artifacts/worker-created.md`,
        canonicalNewArtifact = path.join(ledger, newArtifactPath),
        workerNewArtifact = path.join(worker, "harness", newArtifactPath),
        closeoutPath = `${packagePath}/closeout.md`,
        canonicalCloseout = path.join(ledger, closeoutPath),
        workerCloseout = path.join(worker, "harness", closeoutPath),
        artifactBody = "# Worker generated artifact\n",
        amendedArtifactBody = "# Renamed worker artifact\n",
        revisedCloseout =
          "## Summary\nTask submit carries the revised closeout with the repository cut.\n" +
          "## Verification\nThe integration fixture inspected the durable submission event.\n" +
          "## Residual Risk\nNo additional risk in this fixture.\n" +
          "## Same Mechanism Elsewhere\nNew task-package files must cross the same document acceptance path.\n";
      assert.equal(existsSync(workerArtifact), true, "existing task artifacts are mirrored into the worktree");
      const centerBeforeRename = statSync(canonicalArtifact),
        workerBeforeRename = statSync(workerArtifact);
      assert.equal(workerBeforeRename.dev, centerBeforeRename.dev);
      assert.notEqual(workerBeforeRename.ino, centerBeforeRename.ino, "worktree files are independent from the center");
      const replacementPath = path.join(path.dirname(workerArtifact), ".worker-generated.md.tmp");
      writeFileSync(replacementPath, amendedArtifactBody);
      renameSync(replacementPath, workerArtifact);
      assert.notEqual(
        statSync(workerArtifact).ino,
        statSync(canonicalArtifact).ino,
        "atomic replacement keeps the worktree independent",
      );
      assert.equal(readFileSync(canonicalArtifact, "utf8"), originalArtifactBody);

      unlinkSync(workerCloseout);
      writeFileSync(workerCloseout, revisedCloseout);
      mkdirSync(path.dirname(workerNewArtifact), { recursive: true });
      writeFileSync(workerNewArtifact, artifactBody);
      assert.equal(existsSync(canonicalNewArtifact), false, "new files are not hard-linked into the canonical ledger");
      assert.doesNotMatch(readFileSync(canonicalCloseout, "utf8"), /revised closeout/u);
      mkdirSync(path.join(worker, "src"), { recursive: true });
      writeFileSync(path.join(worker, "src", "delivery.ts"), "export const delivered=true;\n");
      surfaceGit(worker, "add", "src/delivery.ts");
      surfaceGit(worker, "commit", "-qm", "test: repository delivery");
      const rejectedFormat = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
      assert.equal(rejectedFormat.outcome, "op_rejected", JSON.stringify(rejectedFormat));
      assert.equal(rejectedFormat.code, "invalid_submission", JSON.stringify(rejectedFormat));
      assert.match(String(rejectedFormat.rejectionExplanation), /FORMAT_CHECK_FAILED/u);
      assert.match(String(rejectedFormat.rejectionExplanation), /npx prettier --write/u);

      writeFileSync(path.join(worker, "src", "delivery.ts"), "export const delivered = true;\n");
      surfaceGit(worker, "add", "src/delivery.ts");
      surfaceGit(worker, "commit", "-qm", "test: format repository delivery");
      const deliveryHead = surfaceGit(worker, "rev-parse", "HEAD");

      let submitted = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
      for (let attempt = 0; submitted.outcome === "pending" && attempt < 4; attempt += 1) {
        await waitForFixturePublication(cell, submitted.opId, holder);
        submitted = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
      }
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      await waitForFixturePublication(cell, submitted.opId, holder);
      const event = makeTaskEventReader({ repoId, rootDir })
        .read()
        .events.find((entry) => isTaskEvent(entry) && entry.type === "execution_submitted" && entry.taskId === taskId);
      assert.ok(event && isTaskEvent(event) && event.type === "execution_submitted");
      assert.equal(event.payload.execution.submission?.commitSha, deliveryHead);
      assert.ok(
        event.payload.execution.submission?.artifacts?.some((artifact) => artifact.path === artifactPath),
        `submission must refresh the changed worker artifact ${artifactPath}`,
      );
      assert.ok(
        event.payload.execution.submission?.artifacts?.some((artifact) => artifact.path === newArtifactPath),
        `submission must also accept new artifact ${newArtifactPath} from the task worktree`,
      );
      assert.ok(event.payload.execution.submission?.changedFiles?.includes("src/delivery.ts"));
      assert.ok(event.payload.execution.submission?.productionDelta);
      assert.equal(
        readFileSync(canonicalCloseout, "utf8"),
        upsertCloseoutSubmissionFacts(revisedCloseout, event.payload.execution.submission!),
      );
      assert.equal(readFileSync(canonicalArtifact, "utf8"), amendedArtifactBody);
      const amendedAnchor = event.payload.execution.submission?.artifacts?.find(
        (artifact) => artifact.path === artifactPath,
      );
      assert.ok(amendedAnchor, `submission must freeze the renamed ${artifactPath} blob`);
      const contentReader = makeTaskEventReader({ repoId, rootDir });
      try {
        const frozenArtifact = readSubmissionArtifact(
          {
            store: contentReader,
            cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
          },
          packagePath,
          artifactPath,
          amendedAnchor.revision,
          amendedAnchor.blobSha256,
        );
        assert.equal(Buffer.from(frozenArtifact.body).toString("utf8"), amendedArtifactBody);
      } finally {
        await contentReader.drain();
      }
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  for (const external of [false, true])
    test(`bidirectional single-root with ${external ? "renamed ignored ledger" : "ignored subrepo"} preserves canonical updates and refreshes clean worktrees`, async () => {
      const temporaryRoot = mkdtempSync(path.join(tmpdir(), "ha-dual-root-local-")),
        rootDir = path.join(temporaryRoot, "repo"),
        ledger = path.join(rootDir, external ? "ledger-data" : "harness"),
        taskId = "task-dual-root-local",
        executionId1 = "execution-dual-root-1",
        repoId = workspaceId("dual-root-local"),
        workerHolder = withPolicyGroup(
          {
            actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker" } },
            source: "local" as const,
          },
          "admin",
        ),
        ceoActor = withPolicyGroup(
          {
            actor: { principal: { personId: "owner" }, executor: null },
            source: "local" as const,
          },
          "admin",
        );
      mkdirSync(rootDir);
      surfaceInitRepo(rootDir);
      surfaceGit(rootDir, "branch", "-M", "main");
      writeFileSync(path.join(rootDir, ".gitignore"), "harness/\nledger-data/\n.harness/\n.worktrees/\n");
      surfaceGit(rootDir, "add", ".gitignore");
      surfaceGit(rootDir, "commit", "-qm", "test: ignore subrepo harness");
      mkdirSync(ledger);
      surfaceInitRepo(ledger);
      writeFileSync(path.join(ledger, "harness.yaml"), "settings:\n  closeout:\n    profile: strict\n");
      if (external) {
        mkdirSync(path.join(rootDir, "harness"));
        writeFileSync(path.join(rootDir, "harness", "harness.yaml"), "layout:\n  authoredRoot: ledger-data\n");
      }
      const cell = await openGoldenBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "dual-root-local-fixture",
      });
      try {
        await seedBuiltinSchedules({ cell, binding: workerHolder });
        const created = await cell.run({ kind: "task-create", taskId, title: "Dual root local test" }, ceoActor);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, ceoActor);
        const packagePath = String((created as { readonly packagePath?: string }).packagePath);
        writeFileSync(path.join(ledger, packagePath, "task_plan.md"), realizedTaskPlan("Dual root local test"));
        const planReceipt = await cell.run({ kind: "doc-submit", paths: [`${packagePath}/task_plan.md`] }, ceoActor);
        assert.equal(planReceipt.outcome, "applied", JSON.stringify(planReceipt));
        await waitForFixturePublication(cell, planReceipt.opId, ceoActor);
        const canonicalPlan = path.join(ledger, packagePath, "task_plan.md"),
          canonicalCloseout = path.join(ledger, packagePath, "closeout.md"),
          explainerPath = `${packagePath}/artifacts/explainer.html`,
          canonicalExplainer = path.join(ledger, explainerPath),
          planV1 = readFileSync(canonicalPlan, "utf8");

        // Leave canonical closeout as the untouched skeleton from task-create; start worker worktree.
        const started = await cell.run({ kind: "task-start", taskId, executionId: executionId1 }, workerHolder);
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        await waitForFixturePublication(cell, started.opId, workerHolder);

        const worker = path.join(rootDir, ".worktrees", taskId),
          workerPlan = path.join(worker, external ? "ledger-data" : "harness", packagePath, "task_plan.md"),
          workerCloseout = path.join(worker, external ? "ledger-data" : "harness", packagePath, "closeout.md"),
          workerExplainer = path.join(worker, external ? "ledger-data" : "harness", explainerPath);
        assert.equal(readFileSync(workerPlan, "utf8"), planV1);

        // CEO updates canonical task_plan.md while worker worktree still holds v1.
        const planV2 = `${planV1}\n## Rework Round 2\nVerify single-root propagation.\n`;
        writeFileSync(canonicalPlan, planV2);
        const planSubmit = await cell.run({ kind: "doc-submit", paths: [`${packagePath}/task_plan.md`] }, ceoActor);
        assert.equal(planSubmit.outcome, "applied", JSON.stringify(planSubmit));
        await waitForFixturePublication(cell, planSubmit.opId, ceoActor);

        // Worker leaves workerPlan at v1, writes full closeout + explainer.html only inside worktree.
        const fullCloseout =
            "## Summary\nWorker implemented delivery and wrote closeout inside the worktree.\n" +
            "## Verification\nTargeted integration test inspected frozen event.\n" +
            "## Residual Risk\nNone.\n" +
            "## Same Mechanism Elsewhere\nChecked edge and external layouts.\n",
          explainerBody = "<!doctype html><html><body><h1>Single Root Explainer</h1></body></html>\n";
        writeFileSync(workerCloseout, fullCloseout);
        mkdirSync(path.dirname(workerExplainer), { recursive: true });
        writeFileSync(workerExplainer, explainerBody);
        mkdirSync(path.join(worker, "src"), { recursive: true });
        writeFileSync(path.join(worker, "src", "feature.ts"), "export const ok = true;\n");
        surfaceGit(worker, "add", "src/feature.ts");
        surfaceGit(worker, "commit", "-qm", "feat: dual root worktree change");

        let submitted = await cell.run({ kind: "task-submit", taskId, executionId: executionId1 }, workerHolder);
        for (let attempt = 0; submitted.outcome === "pending" && attempt < 4; attempt += 1) {
          await waitForFixturePublication(cell, submitted.opId, workerHolder);
          submitted = await cell.run({ kind: "task-submit", taskId, executionId: executionId1 }, workerHolder);
        }
        assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
        await waitForFixturePublication(cell, submitted.opId, workerHolder);

        const event = makeTaskEventReader({ repoId, rootDir })
          .read()
          .events.find(
            (entry) => isTaskEvent(entry) && entry.type === "execution_submitted" && entry.taskId === taskId,
          );
        assert.ok(event && isTaskEvent(event) && event.type === "execution_submitted");
        assert.equal(
          readFileSync(canonicalCloseout, "utf8"),
          upsertCloseoutSubmissionFacts(fullCloseout, event.payload.execution.submission!),
          "single submit must freeze the worktree closeout with auto-computed submission facts",
        );
        assert.equal(readFileSync(canonicalExplainer, "utf8"), explainerBody);
        assert.equal(
          readFileSync(canonicalPlan, "utf8"),
          planV2,
          "untouched v1 task_plan.md in worktree must never roll back canonical v2 task_plan.md",
        );
        const explainerAnchor = event.payload.execution.submission?.artifacts?.find((a) => a.path === explainerPath);
        assert.ok(explainerAnchor, "submission must freeze explainer.html artifact from worktree");
        const contentReader = makeTaskEventReader({ repoId, rootDir });
        try {
          const frozen = readSubmissionArtifact(
            {
              store: contentReader,
              cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
            },
            packagePath,
            explainerPath,
            explainerAnchor.revision,
            explainerAnchor.blobSha256,
          );
          assert.equal(frozen.body, explainerBody);
        } finally {
          await contentReader.drain();
        }

        // Reverse sync on next dispatch / worktree setup: refreshes unmodified worker task_plan.md & base to v2.
        await runWorktreeSetup({ rootDir, cwd: worker, taskId, steps: [], fresh: false });
        assert.equal(
          readFileSync(workerPlan, "utf8"),
          planV2,
          "re-setup must refresh unmodified worktree task_plan.md to latest canonical v2",
        );
        assert.equal(
          readFileSync(taskWorktreeDocumentBase(worker, `${packagePath}/task_plan.md`), "utf8"),
          planV2,
          "taskWorktreeDocumentBase must align with refreshed canonical task_plan.md",
        );

        // Concurrent divergence: worker edits task_plan AND CEO updates canonical to v3 -> CAS rejects cleanly.
        const planV3 = `${planV2}\n## Round 3\nConcurrent edit check.\n`;
        writeFileSync(canonicalPlan, planV3);
        const planV3Submit = await cell.run({ kind: "doc-submit", paths: [`${packagePath}/task_plan.md`] }, ceoActor);
        assert.equal(planV3Submit.outcome, "applied", JSON.stringify(planV3Submit));
        await waitForFixturePublication(cell, planV3Submit.opId, ceoActor);

        writeFileSync(workerPlan, `${planV2}\n## Worker conflicting note\n`);
        const conflict = await cell.run({ kind: "doc-submit", taskId }, workerHolder);
        assert.equal(conflict.outcome, "op_rejected", JSON.stringify(conflict));
        assert.equal(readFileSync(canonicalPlan, "utf8"), planV3, "CAS conflict must keep canonical v3 intact");
      } finally {
        await cell.close();
        removeTempRepository(temporaryRoot);
      }
    });

  test("task submit and amend automatically refresh stale managed submission facts in closeout.md while keeping authored Summary verbatim", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-submit-closeout-facts-")),
      ledger = path.join(rootDir, "harness"),
      taskId = "task-submit-closeout-facts",
      executionId = "execution-submit-closeout-facts",
      repoId = workspaceId("submit-closeout-facts"),
      holder = withPolicyGroup(
        {
          actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker" } },
          source: "local" as const,
        },
        "admin",
      );
    surfaceInitRepo(rootDir);
    surfaceGit(rootDir, "branch", "-M", "main");
    writeFileSync(path.join(rootDir, ".gitignore"), "harness/\nledger-data/\n.harness/\n.worktrees/\n");
    surfaceGit(rootDir, "add", ".gitignore");
    surfaceGit(rootDir, "commit", "-qm", "test: fixture exclusions");
    mkdirSync(ledger);
    surfaceInitRepo(ledger);
    writeFileSync(path.join(ledger, "harness.yaml"), "settings:\n  closeout:\n    profile: strict\n");
    const cell = await openGoldenBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "submit-closeout-facts-fixture",
    });
    try {
      await seedBuiltinSchedules({ cell, binding: holder });
      const created = await cell.run({ kind: "task-create", taskId, title: "Auto refresh closeout facts" }, holder);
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
        "Auto refresh closeout facts",
      );
      const started = await cell.run({ kind: "task-start", taskId, executionId }, holder);
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await waitForFixturePublication(cell, started.opId, holder);

      const worker = path.join(rootDir, ".worktrees", taskId),
        canonicalCloseout = path.join(ledger, packagePath, "closeout.md"),
        workerCloseout = path.join(worker, "harness", packagePath, "closeout.md"),
        staleSha = "1".repeat(40),
        authoredHeader =
          "## Summary\n\nAuthored summary prose stays byte-for-byte untouched across submit and amend.\n\n" +
          "## Verification\n\nIntegration test verifies automatic facts refresh.\n\n" +
          "## Residual Risk\n\nNone.\n\n" +
          "## Same Mechanism Elsewhere\n\nShared with PR body facts.\n",
        staleCloseout = `${authoredHeader}\n${CLOSEOUT_FACTS_START}\n## Delivery Facts\n- Delivery commit: \`${staleSha}\`\n${CLOSEOUT_FACTS_END}\n`;

      writeFileSync(workerCloseout, staleCloseout);
      mkdirSync(path.join(worker, "src"), { recursive: true });
      writeFileSync(path.join(worker, "src", "first.ts"), "export const first = 1;\n");
      surfaceGit(worker, "add", "src/first.ts");
      surfaceGit(worker, "commit", "-qm", "feat: first cut");
      const firstCommit = surfaceGit(worker, "rev-parse", "HEAD");

      let firstSubmit = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
      for (let attempt = 0; firstSubmit.outcome === "pending" && attempt < 4; attempt += 1) {
        await waitForFixturePublication(cell, firstSubmit.opId, holder);
        firstSubmit = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
      }
      assert.equal(firstSubmit.outcome, "applied", JSON.stringify(firstSubmit));
      await waitForFixturePublication(cell, firstSubmit.opId, holder);

      const afterFirst = readFileSync(canonicalCloseout, "utf8");
      assert.ok(afterFirst.startsWith(authoredHeader), "authored Summary prose preserved byte-for-byte on submit");
      assert.ok(afterFirst.includes(`Delivery commit: \`${firstCommit}\``), "managed block refreshed to first commit");
      assert.ok(afterFirst.includes(`"src/first.ts"`), "managed block includes changed path");
      assert.ok(afterFirst.includes("Submission digest: `sha256:"), "managed block includes submission digest");
      assert.ok(!afterFirst.includes(staleSha), "stale commit SHA removed");
      assert.equal(
        readFileSync(workerCloseout, "utf8"),
        afterFirst,
        "worktree closeout matches canonical after submit",
      );
      const submittedEvents = makeTaskEventReader({ repoId, rootDir })
        .read()
        .events.filter(
          (entry) => isTaskEvent(entry) && entry.type === "execution_submitted" && entry.taskId === taskId,
        );
      assert.equal(submittedEvents.length, 1);
      assert.equal(
        submittedEvents[0]!.payload.documentClaims?.some((claim) => claim.path === `${packagePath}/closeout.md`),
        false,
        "execution_submitted must not claim closeout.md directly (published via doc-event/v1 preserve=false instead)",
      );

      // Second commit + submit --amend without editing closeout.md.
      writeFileSync(path.join(worker, "src", "second.ts"), "export const second = 2;\n");
      surfaceGit(worker, "add", "src/second.ts");
      surfaceGit(worker, "commit", "-qm", "feat: amended cut");
      const secondCommit = surfaceGit(worker, "rev-parse", "HEAD");

      let amendedSubmit = await cell.run({ kind: "task-submit", taskId, executionId, amend: true }, holder);
      for (let attempt = 0; amendedSubmit.outcome === "pending" && attempt < 4; attempt += 1) {
        await waitForFixturePublication(cell, amendedSubmit.opId, holder);
        amendedSubmit = await cell.run({ kind: "task-submit", taskId, executionId, amend: true }, holder);
      }
      assert.equal(amendedSubmit.outcome, "applied", JSON.stringify(amendedSubmit));
      await waitForFixturePublication(cell, amendedSubmit.opId, holder);

      const afterAmend = readFileSync(canonicalCloseout, "utf8");
      assert.ok(afterAmend.startsWith(authoredHeader), "authored Summary prose preserved byte-for-byte on amend");
      assert.ok(
        afterAmend.includes(`Delivery commit: \`${secondCommit}\``),
        "managed block refreshed to amended commit",
      );
      assert.ok(afterAmend.includes(`"src/second.ts"`), "managed block includes amended changed path");
      assert.ok(!afterAmend.includes(firstCommit), "first commit SHA replaced on amend");
      assert.equal(readFileSync(workerCloseout, "utf8"), afterAmend, "worktree closeout matches canonical after amend");
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  // --- Consolidated from submit-review-cli.integration.test.ts ---

  // dec_6A77D43B8523823ABA1F5E4D3C CH1: a matching path reviewer *replaces* the default seat. The
  // old contract dispatched both and demanded two dispatches; a cut now holds exactly one seat, so
  // this test asserts the replacement instead of the retired pair.
  test("CLI submit of a pushed delivery seats the matching path reviewer instead of the default", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-submit-review-cli-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "submit-review-cli",
      taskId = "task-auto-review",
      executionId = "execution-auto-review",
      daemonId = "submit-review-cli",
      uid = process.getuid?.() ?? 0;
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    initIngressRepo(root, uid);
    git(root, "branch", "-M", "main");
    mkdirSync(path.join(root, "tools", "gates"), { recursive: true });
    for (const file of [
      "tools/task-risk-floor.mjs",
      "tools/task-risk-manifest.json",
      "tools/check-pr-governance.mjs",
      "tools/gate-manifest.json",
      "tools/gates/git.mjs",
      "packages/kernel/src/domain/protected-surface-governance.ts",
    ]) {
      const target = path.join(root, file);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(path.resolve(file), target);
    }
    git(root, "add", "tools");
    git(root, "commit", "-qm", "test: install repository risk assessor");
    const settingsPath = path.join(root, "harness", "harness.yaml");
    writeFileSync(
      settingsPath,
      readFileSync(settingsPath, "utf8").replace(
        "settings:\n",
        "settings:\n  closeout:\n    profile: strict\n  roles:\n    defaultReviewer: auto-reviewer\n" +
          "  review:\n    pathReviewers:\n      - path-reviewer src/\n",
      ),
    );
    git(root, "add", "harness/harness.yaml");
    git(root, "commit", "-qm", "test: configure automatic review");
    const origin = path.join(parent, "origin.git");
    execFileSync("git", ["clone", "--bare", root, origin], { stdio: "pipe" });
    git(root, "remote", "add", "origin", origin);
    git(root, "fetch", "origin");
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    const executablePath = writeProviderExecutable(path.join(parent, "codex-stub.mjs"), "process.exit(0);\n"),
      auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
      } as const;
    const host = await openDaemonHost({
      daemonId,
      userRoot,
      runtimeDiscover: () => [{ ...installation, executablePath }],
      runtimeLaunch: () => {
        return {
          pid: 4310,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        };
      },
    });
    await host.attachmentsSettled();
    const endpoint = localUserDaemonEndpoint(userRoot, daemonId),
      transport = createUnixSocketTransportServer({
        daemonId,
        socketPath: endpoint,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
      });
    await transport.start();
    try {
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: definition.instanceId,
          name: "Isolated reviewer",
          kindId: definition.kindId,
          installationId: definition.installationId,
          providerId: definition.providerId,
          models: [definition.model],
          permissionMode: "workspace-write",
          isolationState: "enforced",
          authMode: "subscription",
        },
        auth,
      );
      const run = (action: Parameters<typeof host.run>[1]) => host.run(repoId, action, auth),
        publish = async (opId: string) => {
          const receipt = await run({
            kind: "receipt-show",
            opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 5000,
          });
          assert.equal(receipt.wait?.state, "satisfied", JSON.stringify(receipt));
        };
      for (const id of ["auto-reviewer", "path-reviewer"])
        assert.equal(
          (
            await run({
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id,
                name: id,
                instructions: "Independently review the submitted cut.",
                runtimes: [{ type: "codex", model: definition.model }],
                role: "reviewer",
              },
            })
          ).outcome,
          "applied",
        );
      const created = await run({
        kind: "task-create",
        taskId,
        title: "Automatic CLI review",
        presetId: "standard-task",
        riskTier: "low",
      });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await publish(created.opId);
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(root, packagePath, (planPath) => run({ kind: "doc-submit", paths: [planPath] }));
      const started = await run({ kind: "task-start", taskId, executionId });
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await publish(started.opId);
      const checkout = path.join(root, ".worktrees", taskId);
      mkdirSync(path.join(checkout, "src"), { recursive: true });
      writeFileSync(path.join(checkout, "src", "delivery.ts"), "export const delivered = true;\n");
      mkdirSync(path.join(checkout, "packages", "app", "src"), { recursive: true });
      writeFileSync(path.join(checkout, "packages", "app", "src", "auth.ts"), "export const authChange = true;\n");
      git(checkout, "add", "src/delivery.ts");
      git(checkout, "add", "packages/app/src/auth.ts");
      git(checkout, "commit", "-qm", "feat: deliver the reviewed change");
      git(checkout, "push", "-u", "origin", taskId);
      writeFileSync(
        path.join(root, "harness", packagePath, "closeout.md"),
        "# Closeout\n\n## Summary\n\nDeliver the source change pushed to the isolated local origin.\n\n" +
          "## Verification\n\nInspect real CLI submit and dispatches output.\n\n" +
          "## Residual Risk\n\nProvider execution uses an isolated stub.\n\n" +
          "## Same Mechanism Elsewhere\n\nSubmit and amend share cut review dispatch.\n",
      );
      const env = {
          ...process.env,
          HARNESS_DAEMON_USER_ROOT: userRoot,
          HARNESS_DAEMON_ID: daemonId,
          HARNESS_DAEMON_ENDPOINT: endpoint,
          HARNESS_DAEMON_REPO_ID: undefined,
          HARNESS_ACTOR: undefined,
          HARNESS_EXECUTION_CREDENTIAL: undefined,
          HARNESS_DAEMON_RELAY: undefined,
        },
        cli = (args: string[]) => spawnCli(["--root", checkout, "--repo", repoId, "--json", ...args], env);
      const submitted = await cli(["task", "submit", taskId, "--execution-id", executionId]);
      t.diagnostic(`ha task submit ${taskId}\n${submitted.stdout}${submitted.stderr}`);
      assert.equal(submitted.status, 0, JSON.stringify(submitted));
      const submittedReceipt = JSON.parse(submitted.stdout) as Record<string, unknown>,
        assessment = submittedReceipt.riskTierAssessment as Record<string, unknown>;
      assert.equal(submittedReceipt.outcome, "applied");
      assert.equal(assessment.declaredTier, "low");
      assert.equal(assessment.effectiveTier, "high");
      assert.ok(
        Array.isArray(assessment.reasons) &&
          assessment.reasons.some((reason) =>
            String(reason).includes("sensitive repository surface: packages/app/src/auth.ts"),
          ),
      );
      const humanSubmitted = await spawnCli(
        ["--root", checkout, "--repo", repoId, "task", "submit", taskId, "--execution-id", executionId],
        env,
      );
      assert.equal(humanSubmitted.status, 0, `${humanSubmitted.stdout}\n${humanSubmitted.stderr}`);
      assert.match(humanSubmitted.stdout, /risk tier raised: low -> high/u);
      assert.match(humanSubmitted.stdout, /sensitive repository surface: packages\/app\/src\/auth\.ts/u);
      const dispatches = await cli(["task", "dispatches", taskId]);
      t.diagnostic(`ha task dispatches ${taskId}\n${dispatches.stdout}${dispatches.stderr}`);
      assert.equal(dispatches.status, 0, JSON.stringify(dispatches));
      assert.match(dispatches.stdout, /path-reviewer/u);
      assert.doesNotMatch(dispatches.stdout, /auto-reviewer/u);
      const initialDispatches = JSON.parse(dispatches.stdout).dispatches as { dispatchId: string; agentId: string }[];
      assert.equal(
        initialDispatches.length,
        1,
        "the path rule replaces the default seat rather than opening a second review gate",
      );
      assert.equal(initialDispatches[0]?.agentId, "path-reviewer");
      const retry = await cli(["task", "submit", taskId, "--execution-id", executionId]);
      t.diagnostic(`repeat ha task submit ${taskId}\n${retry.stdout}${retry.stderr}`);
      assert.equal(retry.status, 0, JSON.stringify(retry));
      const repeated = await cli(["task", "dispatches", taskId]);
      assert.equal(repeated.status, 0, JSON.stringify(repeated));
      assert.deepEqual(
        JSON.parse(repeated.stdout).dispatches.map(({ dispatchId }: { dispatchId: string }) => dispatchId),
        initialDispatches.map(({ dispatchId }) => dispatchId),
        "repeated submit preserves the seat's dispatch identity",
      );
    } finally {
      await transport.stop();
      await host.close();
      removeTempRepository(parent);
    }
  });

  test(
    "first task review avoids impl vendor, rotates cross-row LRU, and falls back to same-vendor when exhausted",
    { timeout: 90_000 },
    async () => {
      const h = await createMultiVendorHarness();
      try {
        await h.installAgents();

        // Task 1: impl on agy-1 (google) -> avoids google -> picks deepseek-1 (row 1).
        const t1 = await h.createAndImplementTask("task-v1", "exe-v1-1", "agy-1", "impl-v1-1");
        await h.submitCut("task-v1", "exe-v1-1");
        const r1 = latestReviewerDispatchFor(h, "task-v1");
        assert.equal(r1.payload.instanceId, "deepseek-1");
        assert.equal(r1.payload.definitionSnapshot?.model, "deepseek-v4.1-flash");
        await h.recordReviewVerdict(
          "task-v1",
          t1.packagePath,
          "exe-v1-1",
          r1.payload.dispatchId,
          r1.payload.runtimeSessionId,
          "approved",
        );
        await h.settleLast(r1.payload.runtimeSessionId, { bindSession: true });

        // Task 2: impl on agy-1 (google) -> avoids google -> LRU rotates from deepseek-1 to codex-1.
        const t2 = await h.createAndImplementTask("task-v2", "exe-v2-1", "agy-1", "impl-v2-1");
        await h.submitCut("task-v2", "exe-v2-1");
        const r2 = latestReviewerDispatchFor(h, "task-v2");
        assert.equal(r2.payload.instanceId, "codex-1");
        assert.equal(r2.payload.definitionSnapshot?.model, "gpt-5.4");
        await h.recordReviewVerdict(
          "task-v2",
          t2.packagePath,
          "exe-v2-1",
          r2.payload.dispatchId,
          r2.payload.runtimeSessionId,
          "approved",
        );
        await h.settleLast(r2.payload.runtimeSessionId, { bindSession: true });

        // Task 3: impl on codex-1 (openai) -> avoids openai -> picks deepseek-1 (older recency than agy-1 from impl-v2-1).
        const t3 = await h.createAndImplementTask("task-v3", "exe-v3-1", "codex-1", "impl-v3-1");
        await h.submitCut("task-v3", "exe-v3-1");
        const r3 = latestReviewerDispatchFor(h, "task-v3");
        assert.equal(r3.payload.instanceId, "deepseek-1");
        assert.equal(r3.payload.definitionSnapshot?.model, "deepseek-v4.1-flash");
        await h.recordReviewVerdict(
          "task-v3",
          t3.packagePath,
          "exe-v3-1",
          r3.payload.dispatchId,
          r3.payload.runtimeSessionId,
          "approved",
        );
        await h.settleLast(r3.payload.runtimeSessionId, { bindSession: true });

        // All heterogeneous reviewers disabled -> Task 4 implemented on agy-1 falls back smoothly to same-vendor agy-1.
        h.instanceState["deepseek-1"] = false;
        h.instanceState["codex-1"] = false;
        const t5 = await h.createAndImplementTask("task-v5", "exe-v5-1", "agy-1", "impl-v5-1");
        await h.submitCut("task-v5", "exe-v5-1");
        const r5 = latestReviewerDispatchFor(h, "task-v5");
        assert.equal(r5.payload.instanceId, "agy-1");
        await h.recordReviewVerdict(
          "task-v5",
          t5.packagePath,
          "exe-v5-1",
          r5.payload.dispatchId,
          r5.payload.runtimeSessionId,
          "approved",
        );
        await h.settleLast(r5.payload.runtimeSessionId, { bindSession: true });
      } finally {
        await h.close();
      }
    },
  );
});

// --- Consolidated from verification-receipt-witness.integration.test.ts ---
describe("verification-receipt-witness", () => {
  const cases = createVerificationReceiptWitnessCases();
  test(
    "standard-task verified profile blocks missing, stale, folded, and mismatched receipts and passes valid frozen cut",
    cases.case0,
  );
});

// --- Consolidated from receipt-no-write-settlement.integration.test.ts ---
describe("receipt-no-write-settlement", () => {
  const cases = createReceiptNoWriteSettlementCases();
  test("actions that write nothing to the ledger settle as a definite success", { timeout: 60_000 }, cases.case0);
});

// --- Consolidated from report-size-limit.integration.test.ts ---
describe("report-size-limit", () => {
  const cases = createReportSizeLimitCases();
  test("an oversized dispatch report no longer wedges task completion", { timeout: 60_000 }, cases.case0);
  test("artifacts past the content object contract and prose past the inline cap stay blocked", cases.case1);
});
