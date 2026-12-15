// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import {
  canonicalGateReceipts,
  completionBlockers,
  EXECUTION_DELIVERY_BASELINE_NOTE,
  type ExecutionV1,
  isTaskEvent,
  readDaemonRegistry,
  requiredGateWitnessCount,
  serializeCanonicalEvent,
  sha256Text,
  submissionDigest,
  type TaskLifecycleSnapshot,
  upsertCloseoutSubmissionFacts,
} from "@harness-anything/kernel";
import { serializeCanonicalEventUnchecked } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events";
import {
  HARNESS_LEDGER_WRITER_ENV,
  makeTaskEventReader,
  registerDaemonRepo as registerDaemonRepo_1,
  sqliteLedgerPath,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { emptyCompletionContract, retiredHostedCiSource } from "../../kernel/test/domain/completion.fixtures.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { type DaemonHost, openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import {
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo as registerDaemonRepo_2,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { executionId, fixture, owner, reviewerExecutionBinding, taskId } from "./task-completion-review.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";

// --- Original host: closeout-submit-holder.integration.test.ts ---
describe("closeout-submit-holder", () => {
  test("closeout submit preserves holder authority and resumes one cut after a discarded response", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-closeout-holder-")),
      ledger = path.join(rootDir, "harness"),
      repoId = workspaceId("closeout-holder"),
      taskId = "task-closeout-holder",
      executionId = "execution-closeout-holder",
      holder = withPolicyGroup(
        {
          actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker-holder" } },
          source: "local" as const,
        },
        "admin",
      ),
      other = withPolicyGroup(
        {
          actor: { principal: holder.actor.principal, executor: { kind: "agent" as const, id: "worker-other" } },
          source: "local" as const,
        },
        "admin",
      );
    initRepo(rootDir);
    mkdirSync(ledger);
    initRepo(ledger);
    const cell = await openBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "holder-fixture" });
    try {
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Holder closeout", presetId: "docs-task" },
        holder,
      );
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
        "Holder closeout",
      );
      const started = await cell.run({ kind: "task-start", taskId, executionId }, holder);
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await waitForFixturePublication(cell, started.opId, holder);
      const closeoutPath = path.join(ledger, packagePath, "closeout.md"),
        artifacts = path.join(ledger, packagePath, "artifacts"),
        completeBodyTemplate =
          "## Summary\nDelivered the private report.\n" +
          "## Verification\n- Targeted test passed.\n- Real publication observed.\n" +
          "## Residual Risk\n- 已知缺口：pending external audit.\n- Accepted risk: manual review.\n" +
          "## Same Mechanism Elsewhere\n- Sibling known gap remains unverified.\n";
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(path.join(artifacts, "report.md"), "# Evidence\n\nHolder-bound receipt under test.\n");
      const artifactReceipt = await cell.run({ kind: "doc-submit", taskId }, holder);
      assert.equal(artifactReceipt.outcome, "applied", JSON.stringify(artifactReceipt));
      writeFileSync(closeoutPath, completeBodyTemplate);
      const acceptedCloseout = await cell.run({ kind: "doc-submit", taskId }, holder);
      assert.equal(acceptedCloseout.outcome, "applied", JSON.stringify(acceptedCloseout));
      const submit = async () => {
        let receipt = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
        for (let attempt = 0; receipt.outcome === "pending" && attempt < 4; attempt += 1) {
          await waitForFixturePublication(cell, receipt.opId, holder);
          receipt = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
        }
        return receipt;
      };
      // dec_E369B8616F50A6208B293997E7 CH2 deleted the closeout scaffold comparison: an incomplete
      // body is prose. `closeout-skeleton-submit.integration.test.ts` covers that direct path; this
      // fixture stays on holder authority, so it submits once with the complete body below.
      const foreign = await cell.run({ kind: "task-submit", taskId, executionId }, other);
      assert.equal(foreign.outcome, "op_rejected", JSON.stringify(foreign));
      assert.match(String(foreign.code), /lease/u);
      const submitted = await submit();
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      // Success says success: the affirmation names the execution instead of dumping closeout duties.
      assert.match(
        String(submitted.summary),
        new RegExp(`task-submit: submitted \\(execution: ${executionId}\\)`, "u"),
      );
      assert.doesNotMatch(String(submitted.summary), /Worker must|closeout\.md/u);
      await waitForFixturePublication(cell, submitted.opId, holder);
      const events = () =>
          makeTaskEventReader({ repoId, rootDir })
            .read()
            .events.filter(
              (event) => isTaskEvent(event) && event.taskId === taskId && event.type === "execution_submitted",
            ),
        before = events();
      assert.equal(before.length, 1);
      const first = before[0]!;
      assert.ok(isTaskEvent(first) && first.type === "execution_submitted");
      const packet = first.payload.execution.submission!;
      assert.deepEqual(packet.knownGaps, [
        "- 已知缺口：pending external audit.\n- Accepted risk: manual review.",
        "- Sibling known gap remains unverified.",
      ]);
      assert.deepEqual(packet.verificationNotes, ["- Targeted test passed.\n- Real publication observed."]);
      assert.ok(packet.deliverables.some((item) => item.endsWith("/artifacts/report.md")));
      assert.equal(
        packet.artifacts?.find((artifact) => artifact.path === `${packagePath}/artifacts/report.md`)?.revision,
        artifactReceipt.revision,
      );
      const originalCut = packet.commitSha;
      git(rootDir, "commit", "--allow-empty", "-qm", "test: move public head after delivery");
      // Moving the ledger head after delivery is the out-of-band state this test
      // resumes from; the fixture plays that writer via the daemon's marker.
      execFileSync("git", ["-C", ledger, "commit", "--allow-empty", "-qm", "test: move ledger head after delivery"], {
        encoding: "utf8",
        env: { ...process.env, [HARNESS_LEDGER_WRITER_ENV]: "1" },
      });
      assert.notEqual(git(ledger, "rev-parse", "HEAD"), originalCut);
      const repeated = await submit();
      assert.equal(repeated.outcome, "applied", JSON.stringify(repeated));
      assert.equal(repeated.opId, submitted.opId);
      assert.deepEqual(events(), before, "discarding the response must not create another submission event");
      writeFileSync(
        closeoutPath,
        completeBodyTemplate.replace("Delivered the private report.", "Delivered the amended private report."),
      );
      const bareChanged = await submit();
      assert.equal(bareChanged.outcome, "op_rejected", JSON.stringify(bareChanged));
      assert.match(JSON.stringify(bareChanged.next), new RegExp(`task submit ${taskId} --amend`, "u"));
      // The amend hint rides the rejected receipt; it must survive copy-paste into the CLI parser.
      const hinted = JSON.stringify(bareChanged.next).match(/ha task submit \S+ --amend/u)?.[0];
      assert.ok(hinted, `no submit --amend hint in ${JSON.stringify(bareChanged.next)}`);
      assert.ok(parseThinCommand(hinted.slice("ha ".length).split(" ")).ok, hinted);
      assert.deepEqual(events(), before, "a changed bare retry must not reuse the prior applied receipt");
      let amended = await cell.run({ kind: "task-submit", taskId, executionId, amend: true }, holder);
      for (let attempt = 0; amended.outcome === "pending" && attempt < 4; attempt += 1) {
        await waitForFixturePublication(cell, amended.opId, holder);
        amended = await cell.run({ kind: "task-submit", taskId, executionId, amend: true }, holder);
      }
      assert.equal(amended.outcome, "applied", JSON.stringify(amended));
      await waitForFixturePublication(cell, amended.opId, holder);
      assert.notEqual(amended.opId, submitted.opId);
      assert.equal(events().length, 2);
      const amendedRetry = await submit();
      assert.equal(amendedRetry.outcome, "applied", JSON.stringify(amendedRetry));
      assert.equal(amendedRetry.opId, amended.opId, "retry must point-read the latest amendment");
      assert.equal(events().length, 2);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });
});
// --- Consolidated from closeout-skeleton-submit.integration.test.ts ---
describe("closeout-skeleton-submit", () => {
  const registerDaemonRepo = registerDaemonRepo_1;
  /**
   * dec_E369B8616F50A6208B293997E7 CH2: task create materializes a fixed closeout skeleton and submit
   * reads it as authored prose. The red→green contrast this test carries is one body on both sides:
   * the canonically materialized `closeout.md`, untouched, now submits; before this change the same
   * scaffold comparison rejected it as `closeout_placeholder`.
   */
  test("the closeout skeleton materialized with the task submits untouched", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-closeout-skeleton-")),
      ledger = path.join(rootDir, "harness"),
      repoId = workspaceId("closeout-skeleton"),
      taskId = "task-closeout-skeleton",
      executionId = "execution-closeout-skeleton",
      binding = withPolicyGroup(
        {
          actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker-skeleton" } },
          source: "local" as const,
        },
        "admin",
      );
    initRepo(rootDir);
    mkdirSync(ledger);
    initRepo(ledger);
    const cell = await openBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "skeleton-fixture",
    });
    try {
      // docs-task is artifact-delivering: the delivery is an accepted artifact, not a Git commit, which
      // keeps this test on the closeout boundary alone.
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Closeout skeleton", presetId: "docs-task" },
        binding,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
      const packagePath = String((created as { readonly packagePath?: string }).packagePath),
        closeoutPath = path.join(ledger, packagePath, "closeout.md"),
        skeleton = readFileSync(closeoutPath, "utf8");
      assert.deepEqual(
        [...skeleton.matchAll(/^## .+$/gmu)].map((match) => match[0]),
        [
          "## Summary",
          "## What Changed",
          "## Verification",
          "## Residual Risk",
          "## Same Mechanism Elsewhere",
          "## 摘要",
          "## 验证",
        ],
      );
      await realizeTaskPlanFixture(
        rootDir,
        packagePath,
        async (documentPath) => {
          const receipt = await cell.run({ kind: "doc-submit", paths: [documentPath] }, binding);
          await waitForFixturePublication(cell, receipt.opId, binding);
          return receipt;
        },
        "Closeout skeleton",
      );
      const started = await cell.run({ kind: "task-start", taskId, executionId }, binding);
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await waitForFixturePublication(cell, started.opId, binding);
      mkdirSync(path.join(ledger, packagePath, "artifacts"), { recursive: true });
      writeFileSync(path.join(ledger, packagePath, "artifacts/report.md"), "# Evidence\n\nSkeleton boundary.\n");
      const retainedArtifact = path.join(ledger, packagePath, "artifacts/retained.md");
      writeFileSync(retainedArtifact, "# Retained evidence\n");
      const artifact = await cell.run({ kind: "doc-submit", taskId }, binding);
      assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
      await waitForFixturePublication(cell, artifact.opId, binding);

      // One eligible edit and one forbidden deletion exercise partial synchronization.
      unlinkSync(retainedArtifact);
      writeFileSync(
        path.join(ledger, packagePath, "artifacts/report.md"),
        "# Evidence\n\nUpdated artifact before submit.\n",
      );
      const pendingDocuments = await cell.run({ kind: "doc-status", taskId }, binding);
      assert.equal(pendingDocuments.detail?.kind, "doc_sync", JSON.stringify(pendingDocuments));
      assert.match(
        JSON.stringify(pendingDocuments.detail?.kind === "doc_sync" ? pendingDocuments.detail.deletions : []),
        /retained\.md/u,
        JSON.stringify(pendingDocuments),
      );
      // The untouched skeleton — prompt sentences and all — is a valid authored closeout.
      const submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      assert.doesNotMatch(JSON.stringify(submitted), /materialized template|retains template prose/u);
      assert.match(
        JSON.stringify((submitted as unknown as { warnings: unknown }).warnings),
        /unsynchronized.*retained\.md.*CEO/u,
        JSON.stringify((submitted as unknown as { steps: unknown }).steps),
      );
      await waitForFixturePublication(cell, submitted.opId, binding);
      const packet = makeTaskEventReader({ repoId, rootDir })
        .read()
        .events.flatMap((event) =>
          isTaskEvent(event) && event.taskId === taskId && event.type === "execution_submitted"
            ? [event.payload.execution.submission!]
            : [],
        )
        .at(-1)!;
      // Recorded verbatim: the claim is the scaffold's own Summary paragraph, unfiltered by heading
      // normalization or locale. Compare against the skeleton body rather than a hardcoded sentence.
      const summaryStart = skeleton.indexOf("## Summary\n"),
        summaryEnd = skeleton.indexOf("\n## What Changed", summaryStart);
      assert.equal(packet.completionClaim, skeleton.slice(summaryStart + "## Summary\n".length, summaryEnd).trim());
      assert.equal(packet.verificationNotes.length, 1);
      assert.deepEqual(packet.knownGaps, packet.residualRisks);

      // Restore the locally deleted file before exercising an unrelated valid amendment.
      assert.ok(packet.artifacts?.some((artifact) => artifact.path.endsWith("/artifacts/retained.md")));
      writeFileSync(retainedArtifact, "# Retained evidence\n");
      // Dirty package prose is accepted by submit itself; no later worker doc-sync is needed.
      writeFileSync(
        closeoutPath,
        "# Closeout\n\n## Summary\nVerified delivery.\n\n## Verification\nDirected tests passed.\n\n## Residual Risk\nNo accepted risk.\n\n## Same Mechanism Elsewhere\nTask-package writes share submit.\n",
      );
      const filled = await cell.run({ kind: "task-submit", taskId, executionId, amend: true }, binding);
      assert.equal(filled.outcome, "applied", JSON.stringify(filled));
      assert.doesNotMatch(
        JSON.stringify((filled as unknown as { warnings?: unknown }).warnings ?? []),
        /materialized template/u,
      );
      assert.equal(
        (await cell.read("repo.tasks.list")).rows
          .find((row) => row.taskId === taskId)
          ?.snapshot.executions.find((execution) => execution.executionId === executionId)?.submission?.completionClaim,
        "Verified delivery.",
      );

      // Negative: every heading present but no prose in Summary derives no claim, so the Submission
      // schema rejects the cut. The refusal names the real defect, not a scaffold comparison.
      writeFileSync(
        closeoutPath,
        "# Closeout\n\n## Summary\n\n## Verification\n\n## Residual Risk\n\n## Same Mechanism Elsewhere\n",
      );
      const empty = await cell.run({ kind: "task-submit", taskId, executionId, amend: true }, binding);
      assert.notEqual(empty.outcome, "applied", JSON.stringify(empty));
      assert.equal(empty.code, "invalid_submission", JSON.stringify(empty));
      assert.match(JSON.stringify(empty.diagnostic), /completionClaim/u);
      assert.doesNotMatch(JSON.stringify(empty), /placeholder/u);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  // Exercise the actual CLI and production renderer, over an isolated transport into a real RepoCell.
  // No receipt or submission is synthesized: task show and doc show read the accepted canonical cut.
  test(
    "incident closeout: real ha task submit → production renderer → check-pr-body",
    {
      skip: process.platform === "win32" ? "requires POSIX executable lookup for the renderer's ha subprocess" : false,
    },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-closeout-incident-")),
        userRoot = path.join(rootDir, "user"),
        repoId = workspaceId("closeout-incident"),
        taskId = "task-closeout-incident",
        executionId = "execution-closeout-incident",
        binding = withPolicyGroup(
          {
            actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker-incident" } },
            source: "local" as const,
          },
          "admin",
        ),
        sourceRoot = fileURLToPath(new URL("../../../", import.meta.url)),
        cli = path.join(sourceRoot, "packages/cli/src/index.ts"),
        execute = promisify(execFile);
      initRepo(rootDir);
      mkdirSync(path.join(rootDir, "harness"));
      initRepo(path.join(rootDir, "harness"));
      writeFileSync(
        path.join(rootDir, "harness/harness.yaml"),
        `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
      );
      registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
      const cell = await openBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "incident-fixture",
        }),
        transport = createUnixSocketTransportServer({
          daemonId: "closeout-incident",
          socketPath: localUserDaemonEndpoint(userRoot, "closeout-incident"),
          createProtocolServer: (authContext, emit) =>
            createJsonRpcProtocolServer({
              host: {
                run: async (_repo: string, action: Parameters<typeof cell.run>[0]) =>
                  // Submit releases the worker lease. Publication reads run as the package owner,
                  // just as task push does after the worker hands back its accepted cut.
                  cell.run(
                    action,
                    action.kind === "doc-show" ? { ...binding, actor: { ...binding.actor, executor: null } } : binding,
                  ),
              } as unknown as DaemonHost,
              build: { loadedBuildId: null, commit: null, builtAt: null },
              authContext,
              emit,
            }),
        });
      await transport.start();
      try {
        const env = {
          ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HARNESS_"))),
          HARNESS_DAEMON_USER_ROOT: userRoot,
          HARNESS_DAEMON_ID: "closeout-incident",
          HARNESS_DAEMON_REPO_ID: repoId,
          HARNESS_ACTOR: "agent:worker-incident",
          HARNESS_TASK_BOUND: "0",
          PR_BASE_SHA: "HEAD",
          PR_HEAD_SHA: "HEAD",
          PATH: `${path.join(rootDir, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
        };
        const publisherEnv = {
          ...env,
          HARNESS_ACTOR: "",
          CLAUDE_CODE_SESSION_ID: "",
          CODEX_THREAD_ID: "",
          CODEX_SESSION_ID: "",
        };
        mkdirSync(path.join(rootDir, "bin"));
        // The renderer launches ha by name. This executable only forwards argv to the real CLI.
        writeFileSync(
          path.join(rootDir, "bin/ha"),
          `#!${process.execPath}\nconst r = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(cli)}, "--root", ${JSON.stringify(rootDir)}, ...process.argv.slice(2)], { stdio: "inherit", env: process.env }); if (r.error) throw r.error; process.exit(r.status ?? 1);\n`,
          { mode: 0o755 },
        );
        for (const file of [".github/pull_request_template.md", "tools/gate-manifest.json"]) {
          mkdirSync(path.dirname(path.join(rootDir, file)), { recursive: true });
          writeFileSync(path.join(rootDir, file), readFileSync(path.join(sourceRoot, file)));
        }
        const created = await cell.run(
          { kind: "task-create", taskId, title: "Incident closeout", presetId: "docs-task" },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        const packagePath = String((created as { readonly packagePath?: string }).packagePath);
        await realizeTaskPlanFixture(
          rootDir,
          packagePath,
          async (documentPath) => {
            const result = await cell.run({ kind: "doc-submit", paths: [documentPath] }, binding);
            await waitForFixturePublication(cell, result.opId, binding);
            return result;
          },
          "Incident closeout",
        );
        const started = await cell.run({ kind: "task-start", taskId, executionId }, binding);
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        await waitForFixturePublication(cell, started.opId, binding);
        // Submit reads generic closeout prose. The PR renderer requires authored English sections.
        const incident =
          "# Closeout\n\n## 验收与原始结果\n\n- exit 0.\n\n## 摘要\n\n事故验收：真实 submit 后正文可渲染。\n\n## 验证\n\n- exit 0.\n";
        writeFileSync(path.join(rootDir, "harness", packagePath, "closeout.md"), incident);
        mkdirSync(path.join(rootDir, "harness", packagePath, "artifacts"), { recursive: true });
        writeFileSync(path.join(rootDir, "harness", packagePath, "artifacts/evidence.txt"), "Incident delivery.\n");
        const submitted = await execute(
          process.execPath,
          [cli, "--root", rootDir, "--json", "task", "submit", taskId],
          {
            cwd: rootDir,
            env,
          },
        );
        t.diagnostic(`ha task submit ${taskId} exit=0\n${submitted.stdout}`);
        const receipt = JSON.parse(submitted.stdout);
        assert.equal(receipt.ok, true, submitted.stdout);
        await waitForFixturePublication(cell, receipt.opId, binding);
        const shown = await cell.run({ kind: "task-show", taskId }, binding);
        t.diagnostic(`Real task-show receipt: ${JSON.stringify(shown)}`);
        const shownSnapshot = JSON.parse(String(shown.evidence)),
          submittedCut = shownSnapshot.executions.find(
            (candidate: { readonly executionId: string }) => candidate.executionId === executionId,
          ).submission;
        const published = await execute(
          process.execPath,
          [cli, "--root", rootDir, "doc", "show", "--path", `harness/${packagePath}/closeout.md`, "--raw"],
          { cwd: rootDir, env: publisherEnv },
        );
        assert.equal(
          published.stdout,
          upsertCloseoutSubmissionFacts(incident, submittedCut),
          "the accepted closeout preserves the incident body and refreshes managed submission facts",
        );
        const render = () =>
          execute(process.execPath, [path.join(sourceRoot, "tools/gates/render-task-pr-body.mjs"), "--task", taskId], {
            cwd: rootDir,
            env: publisherEnv,
          });
        await assert.rejects(render, {
          code: 1,
          stdout: "",
          stderr: /closeout.md must include non-empty level-two sections ## Summary, ## What Changed, ## Verification/u,
        });
        t.diagnostic("render-task-pr-body.mjs exit=1: missing ## Summary, ## What Changed, ## Verification");
        const bodyPath = path.join(rootDir, "pr-body.md");

        // F12: submit accepts this declaration and placeholder prose. Publishing must still exit 0;
        // the independent PR lint, rather than the renderer, owns declaration/content judgments.
        // The Chinese block still needs its authored summary/verification, not a translated template.
        const malformed =
          "# Closeout\n\n## Summary\n\nDelivered.\n\n## What Changed\n\nRecorded the incident.\n\n## Verification\n\nEvent-Migration: ha migrate invented-migration\n\n## Residual Risk\n\nTBD\n\n## 摘要\n\n交付。\n\n## 验证\n\n渲染通过。\n";
        writeFileSync(path.join(rootDir, "harness", packagePath, "closeout.md"), malformed);
        const amended = await execute(
          process.execPath,
          [cli, "--root", rootDir, "--json", "task", "submit", taskId, "--execution-id", executionId, "--amend"],
          { cwd: rootDir, env },
        );
        t.diagnostic(`ha task submit ${taskId} --amend exit=0\n${amended.stdout}`);
        const amendment = JSON.parse(amended.stdout);
        assert.equal(amendment.ok, true, amended.stdout);
        await waitForFixturePublication(cell, amendment.opId, binding);
        const unjudged = await render();
        assert.match(unjudged.stdout, /Event-Migration: ha migrate invented-migration/u);
        assert.match(unjudged.stdout, /## Residual Risk\n\nTBD/u);
        assert.match(unjudged.stdout, /^## 摘要$/mu);
        assert.doesNotMatch(unjudged.stdout, /^# Closeout$/mu);
        writeFileSync(bodyPath, unjudged.stdout);
        await assert.rejects(
          execute(process.execPath, [path.join(sourceRoot, "tools/check-pr-body.mjs"), "--file", bodyPath], {
            cwd: rootDir,
            env,
          }),
          { code: 1, stderr: /Event-Migration names unknown command/u },
        );
        t.diagnostic("F12: accepted malformed declaration and placeholder also render with exit=0");
      } finally {
        await transport.stop();
        await cell.close();
        removeTempRepository(rootDir);
      }
    },
  );
});
// --- Consolidated from amend-review-digest.integration.test.ts ---
describe("amend-review-digest", () => {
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
          f
            .events()
            .filter((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer");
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
        assert.ok(
          reamendedSubmitted?.type === "execution_submitted" && reamendedSubmitted.payload.execution.submission,
        );
        assert.equal(submissionDigest(reamendedSubmitted.payload.execution.submission), secondDigest);
        assert.equal(
          f.launches.length,
          2,
          "runtime dispatch archive must not alter digest or cancel active cut review",
        );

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
        const reviewReceipt = await f.review(
          dispatch.payload.runtimeSessionId,
          `review-${dispatch.payload.dispatchId}`,
        );
        assert.equal(reviewReceipt.outcome, "applied", JSON.stringify(reviewReceipt));
        assert.equal(readFileSync(path.join(launchedCwd, "README.md"), "utf8"), "# Reviewed delivery");
      } finally {
        await f.close();
      }
    },
  );
});
// --- Consolidated from backup-legacy-closeout.integration.test.ts ---
describe("backup-legacy-closeout", () => {
  const registerDaemonRepo = registerDaemonRepo_2;
  test("daemon backup and restore drill read historical task events with a retired fact override", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-backup-legacy-closeout-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      backupDir = path.join(parent, "backup"),
      shadowParent = path.join(parent, "drills"),
      repoId = "backup-legacy-closeout",
      taskId = "task_legacy_closeout";
    rosterRepo(rootDir, repoId);
    registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    const host = await openSignedInHost({ daemonId: repoId, userRoot });
    await host.attachmentsSettled();
    try {
      const taskWrite = await host.run(repoId, { kind: "task-create", taskId, title: "Legacy closeout" }, auth);
      assert.equal(taskWrite.outcome, "applied", JSON.stringify(taskWrite));

      // The daemon host owns this live ledger; wait out its writer instead of failing on SQLITE_BUSY.
      const ledger = new DatabaseSync(sqliteLedgerPath(rootDir), { timeout: 5000 });
      let historicalEvent: Record<string, unknown>, acceptedRevision: number;
      try {
        const row = ledger
          .prepare("SELECT event_json FROM event WHERE json_extract(event_json, '$.payload.task.taskId') = ?")
          .get(taskId) as { readonly event_json: string } | undefined;
        assert.ok(row, "task creation event must be present in the canonical ledger");
        historicalEvent = JSON.parse(row.event_json) as Record<string, unknown>;
        const payload = historicalEvent.payload as { readonly task: Record<string, unknown> };
        payload.task.closeoutOverrides = { fact: false };
        const bytes = serializeCanonicalEventUnchecked(historicalEvent as never);
        ledger
          .prepare(
            "UPDATE event SET event_json = ?, digest = ? WHERE json_extract(event_json, '$.payload.task.taskId') = ?",
          )
          .run(bytes, `sha256:${sha256Text(bytes)}`, taskId);
        acceptedRevision = Number(
          (
            ledger.prepare("SELECT revision FROM ledger_meta WHERE singleton = 1").get() as {
              readonly revision: number;
            }
          ).revision,
        );
      } finally {
        ledger.close();
      }

      const backup = await host.admin({ kind: "backup", rootDir, backupDir }, auth);
      assert.equal(backup.ok, true, JSON.stringify(backup));
      assert.equal(backup.exitCode, 0);

      const drill = await host.admin({ kind: "restore-drill", rootDir, backupDir, shadowParent }, auth);
      assert.equal(drill.ok, true, JSON.stringify(drill));
      assert.equal(drill.exitCode, 0);
      assert.equal(drill.projection?.watermark, acceptedRevision);
      assert.match(drill.projection?.stateDigest ?? "", /^sha256:[0-9a-f]{64}$/u);
      assert.throws(() => serializeCanonicalEvent(historicalEvent as never), /closeoutOverrides/u);
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  async function openSignedInHost(input: Parameters<typeof openDaemonHost>[0]) {
    const repos = readDaemonRegistry({ userRoot: input.userRoot! }).repos;
    signInPolicyTestUser(
      input.userRoot!,
      "writer",
      repos.map((repo) => repo.repoId),
      "admin",
    );
    for (const repo of repos)
      if (repo.canonicalRoot !== null)
        signInAt(input.userRoot!, "writer", ["access-admin"], undefined, repo.canonicalRoot);
    return openDaemonHost(input);
  }
});
// --- Consolidated from commitless-completion-gates.integration.test.ts ---
describe("commitless-completion-gates", () => {
  const actor = { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker" } };

  function snapshot(commitSha: string | null): TaskLifecycleSnapshot {
    return {
      revision: 5,
      task: {
        taskId: "task-artifact-only",
        title: "Artifact-only delivery",
        status: "in_review",
        currentNode: "review",
        iteration: 0,
        completionGateIds: ["ci", "code-doc-reconciliation"],
        createdBy: actor,
        taskClass: "standard",
        presetSnapshotDigest: null,
      },
      executions: [
        {
          schema: "execution/v1",
          executionId: "execution-1",
          taskId: "task-artifact-only",
          nodeId: "implementation",
          iteration: 0,
          state: "submitted",
          actor,
          claimedAt: "2026-09-14T00:00:00.000Z",
          submittedAt: "2026-09-14T00:01:00.000Z",
          closedAt: null,
          gateRuns: [],
          submission: {
            commitSha,
            ...(commitSha === null
              ? {
                  artifacts: [
                    { path: "tasks/task-artifact-only/artifacts/report.md", revision: 4, blobSha256: "a".repeat(64) },
                  ],
                }
              : {}),
            completionClaim: "Delivered the requested cut.",
            deliverables: ["packages/daemon/src/live.ts"],
            outputs: [],
            verificationNotes: ["Verified."],
            knownGaps: [],
            residualRisks: [],
            completionContract: {
              ...emptyCompletionContract,
              gates: [
                {
                  gateId: "ci",
                  appliesTo: "code",
                  witness: {
                    adapterId: "github-actions",
                    ...retiredHostedCiSource,
                    adapterOptions: {
                      workflows: ["rewrite-ci"],
                      branch: "main",
                      event: "push",
                      coverage: "exact",
                      selection: "newest",
                    },
                  },
                },
                {
                  gateId: "code-doc-reconciliation",
                  appliesTo: "code",
                  witness: { adapterId: "code-doc-reconciliation", kind: "internal", adapterOptions: {} },
                },
              ],
            },
          },
        },
      ],
      reviews: [],
      consents: [],
      gateWitnesses: [],
      edgesTaken: [],
      lease: null,
    };
  }

  test("artifact-only cuts skip code gates while committed cuts require merge evidence", () => {
    const context = {
        closeout: "ready" as const,
        closeoutPath: "tasks/task-artifact-only/closeout.md",
        eligibleDirtyPaths: [],
        closeoutGates: { review: false, consent: false, factDisposition: false },
        delivery: { required: true, merged: false, targetBranch: "main", platform: "github" as const },
      },
      artifactOnly = snapshot(null),
      committed = snapshot("b".repeat(40));
    assert.deepEqual(completionBlockers(artifactOnly, "execution-1", context), []);
    assert.equal(requiredGateWitnessCount(artifactOnly, artifactOnly.executions[0]!), 0);
    assert.deepEqual(canonicalGateReceipts(artifactOnly, artifactOnly.executions[0]!), []);
    // A frozen contract that still names the retired code/doc gate demands no witness: the
    // committed cut's next stop is its merge evidence, not a reconciliation.
    assert.equal(completionBlockers(committed, "execution-1", context)[0]?.code, "delivery_missing");
    assert.equal(requiredGateWitnessCount(committed, committed.executions[0]!), 0);
    assert.deepEqual(canonicalGateReceipts(committed, committed.executions[0]!, context.delivery), []);
  });
});
// --- Consolidated from delivery-baseline-rework.integration.test.ts ---
describe("delivery-baseline-rework", () => {
  const worker = withPolicyGroup(
    { actor: { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } }, source: "local" },
    "contributor",
  );
  const reviewer = withPolicyGroup(
    {
      actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent", id: "reviewer" } },
      source: "local",
    },
    "maintainer",
  );

  const git = (rootDir: string, ...args: readonly string[]): string =>
    execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  /** One delivery round: a commit on the task's own branch, a closeout, and the submit that cuts it. */
  async function deliverRound(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    rootDir: string,
    taskId: string,
    packagePath: string,
    executionId: string,
    summary: string,
  ): Promise<string> {
    await cell.settlePendingMaterialization("closeout git commit");
    const worktree = path.join(rootDir, ".worktrees", taskId);
    writeFileSync(path.join(worktree, "DELIVERY.md"), `${summary}\n`);
    git(worktree, "add", "DELIVERY.md");
    git(worktree, "commit", "--quiet", "-m", `test: ${summary}`);
    const tip = git(worktree, "rev-parse", "HEAD");
    const closeoutPath = path.join(rootDir, ".worktrees", taskId, "harness", packagePath, "closeout.md");
    mkdirSync(path.dirname(closeoutPath), { recursive: true });
    writeFileSync(
      closeoutPath,
      `# Closeout\n\n## Summary\n\n${summary} Commit ${tip}.\n\n` +
        "## Verification\n\nVerified.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nNot applicable.\n",
    );
    const submitted = (await cell.run({ kind: "task-submit", taskId, executionId }, worker)) as Record<string, unknown>;
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    return tip;
  }

  function startedExecutions(rootDir: string, repoId: string): readonly ExecutionV1[] {
    return makeTaskEventReader({ repoId, rootDir })
      .read()
      .events.flatMap((event) =>
        event.schema === "task-event/v1" && event.type === "execution_started" ? [event.payload.execution] : [],
      );
  }

  test("a rework execution freezes the delivery branch's fork point, not the advanced project HEAD", async () => {
    const name = "baseline-rework",
      rootDir = mkdtempSync(path.join(tmpdir(), `ha-${name}-`)),
      repoId = workspaceId(name),
      taskId = `task-${name}`;
    git(rootDir, "init", "--quiet", "-b", "main");
    git(rootDir, "config", "user.name", "RepoCell Test");
    git(rootDir, "config", "user.email", "repo-cell@example.invalid");
    git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(path.join(rootDir, "harness/harness.yaml"), `settings:\n`);
    const cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: name });
    const reader = makeTaskEventReader({ repoId, rootDir });
    try {
      const created = (await cell.run({ kind: "task-create", taskId, title: "Baseline rework" }, worker)) as Record<
        string,
        unknown
      >;
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const packagePath = String(created.packagePath);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath: string) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, worker),
      );

      // Round A starts at the fork, delivers on the task branch, and a changes_requested review
      // returns it for rework in the same write (dec_E369B861 CH3).
      const executionA = "execution-baseline-a";
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: executionA }, worker)).outcome,
        "applied",
      );
      await deliverRound(cell, rootDir, taskId, packagePath, executionA, "Round A delivery.");
      const reportDir = path.join(rootDir, "harness", packagePath, "artifacts", "reports");
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(path.join(reportDir, "baseline-rework.md"), "# Review baseline-rework\n\nNeeds revision.\n");
      writeFileSync(
        path.join(reportDir, "baseline-rework.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "Rework the cut.",
          evidenceChecked: ["DELIVERY.md"],
          findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
          resolutions: [],
        }),
      );
      const returned = (await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId: executionA,
          reviewId: "review-baseline-rework",
          fromFile: `harness/${packagePath}/artifacts/reports/baseline-rework.json`,
        },
        reviewer,
      )) as Record<string, unknown>;
      assert.equal(returned.outcome, "applied", JSON.stringify(returned));
      assert.equal(
        (returned.continuation as { outcome: string }).outcome,
        "op_rejected",
        "the recorded verdict does not claim its unavailable worker launched",
      );

      // main advances past the delivery branch's fork while the task sits in rework.
      await cell.settlePendingMaterialization("rework baseline main advance");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "main advanced");

      // Round B appends a commit on the same branch and submits again.
      const executionB = "execution-baseline-b";
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: executionB }, worker)).outcome,
        "applied",
      );
      const responseReceipt = await cell.run(
        {
          kind: "task-respond-review",
          taskId,
          executionId: executionB,
          jsonInput: JSON.stringify({
            responses: [
              {
                reviewId: "review-baseline-rework",
                findingId: "fixture-finding",
                disposition: "adopt",
                rationale: "Round B addresses the blocking fixture finding.",
              },
            ],
          }),
        },
        worker,
      );
      assert.equal(responseReceipt.outcome, "applied", JSON.stringify(responseReceipt));
      const branchTip = await deliverRound(cell, rootDir, taskId, packagePath, executionB, "Round B delivery.");

      const baselines = new Map(
        startedExecutions(rootDir, repoId).map((execution) => [execution.executionId, execution.deliveryBaseline]),
      );
      const baselineA = baselines.get(executionA),
        baselineB = baselines.get(executionB);
      assert.ok(baselineA?.kind === "commit" && baselineB?.kind === "commit");
      // The frozen baseline is the branch's fork point on the default branch — recomputed here
      // independently as merge-base(canonical HEAD, branch tip) — so the reviewer's lineage check,
      // git merge-base --is-ancestor <baseline> <delivery commit>, holds even though main advanced
      // between the rounds (here it advances twice: the rework-time commit above and the ledger's
      // own outbox commits the cell keeps writing to the canonical checkout). Before the fix the
      // round-B baseline froze the advanced main HEAD and the ancestry command below failed.
      const forkPoint = git(rootDir, "merge-base", "HEAD", branchTip);
      assert.equal(baselineA.commitSha, forkPoint);
      assert.equal(baselineB.commitSha, forkPoint);
      git(rootDir, "merge-base", "--is-ancestor", baselineB.commitSha, branchTip);
      // `ha task show --json` must carry the same sentence with the raw start-frozen field, so a
      // reader cannot mistake the comparison cut for a stale delivery head.
      const shown = JSON.parse(String((await cell.run({ kind: "task-show", taskId }, worker)).evidence)) as {
        readonly deliveryBaselineNote?: string;
        readonly executions: readonly { readonly executionId: string; readonly deliveryBaseline?: unknown }[];
      };
      assert.equal(shown.deliveryBaselineNote, EXECUTION_DELIVERY_BASELINE_NOTE);
      assert.deepEqual(
        shown.executions.find((execution) => execution.executionId === executionB)?.deliveryBaseline,
        baselineB,
      );
    } finally {
      await reader.drain();
      await cell.close();
      removeTempRepository(rootDir);
    }
  });
});
