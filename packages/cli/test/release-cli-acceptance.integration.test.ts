// harness-test-tier: integration
import test, { after, describe, before } from "node:test";
import {
  truncateSync,
  existsSync,
  mkdirSync as __m2_mkdirSync,
  mkdtempSync,
  writeFileSync as __m2_writeFileSync,
} from "node:fs";
import { RAW_ARTIFACT_MAX_BYTES, deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import * as shared from "./release-cli-acceptance.fixture.ts";
import {
  assert,
  git,
  mkdirSync,
  path,
  publishedInProcess as published,
  realizedTaskPlan,
  registerInProcess as register,
  runInProcess as run,
  runMaybeInProcess,
  setup,
  stopInProcess as stop,
  writeFileSync,
} from "./daemon-autostart-cli.fixture.ts";
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import __m2_assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import __m2_path from "node:path";
import { readDaemonPid } from "@harness-anything/daemon/internal/daemon-singleton";
import { openBootstrappedRepoCell as openRepoCell } from "../../daemon/test/repo-settings.fixture.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { withPolicyGroup } from "../../daemon/test/keycloak-policy.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { daemonStopEvidence, waitForDaemonProcessExit } from "./daemon-cleanup.fixture.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

describe("release-cli-acceptance", () => {
  const {
    assert,
    docStatusRows,
    existsSync,
    git,
    gitBytes,
    gitHasPath,
    initialize,
    makeTaskEventReader,
    mkdirSync,
    mkdtempSync,
    path,
    readFileSync,
    realizedPlan,
    removeTempRepository,
    run,
    runMaybe,
    runOffline,
    seedSettingsEvent,
    settle,
    sha256Bytes,
    startDaemon,
    statSync,
    stopDaemon,
    tmpdir,
    writeCloseout,
    writeFileSync,
  } = shared;

  test("release acceptance: attributed lifecycle chain create→start→fact→submit→review→consent→complete reaches done", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-release-acc-chain-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "release-acc-chain",
      taskId = "task-release-acc-chain",
      executionId = "execution-release-acc-chain",
      worker = "agent:release-worker",
      reviewer = "agent:release-reviewer";
    initialize(root);
    seedSettingsEvent({ rootDir: root, repoId });
    const reader = makeTaskEventReader({ rootDir: root, repoId });
    try {
      await startDaemon(root, userRoot);
      await run(root, userRoot, ["daemon", "repo", "register", "--repo-id", repoId, "--root", root, "--no-link"]);
      await run(root, userRoot, ["settings", "update", "--closeout-profile", "strict"]);
      const created = await run(root, userRoot, [
        "task",
        "create",
        "--id",
        taskId,
        "--admin",
        "--title",
        "Release Acceptance Chain",
        "--preset",
        "standard-task",
      ]);
      assert.equal(created.status, "accepted_durable", JSON.stringify(created));
      const packagePath = String(created.workspacePackagePath),
        settled = await settle(root, userRoot, String(created.opId));
      assert.equal((settled.git as { state: string }).state, "verified");
      assert.equal((settled.worktree as { state: string }).state, "verified");
      assert.equal((settled.acceptance as { cut: { generation: number } }).cut.generation, 3, JSON.stringify(settled));

      writeFileSync(path.join(root, packagePath, "task_plan.md"), realizedPlan("Release Acceptance Chain"));
      await run(root, userRoot, ["doc", "sync", "--submit", "--path", `${packagePath}/task_plan.md`]);
      await run(root, userRoot, [
        "fact",
        "record",
        "--task",
        taskId,
        "--statement",
        "The release acceptance chain fixture drives every lifecycle stage through the real CLI.",
        "--source",
        `test:${taskId}`,
      ]);
      await run(root, userRoot, ["task", "start", taskId, "--execution-id", executionId], worker);
      writeCloseout(root, packagePath, "The chain fixture executed once.");
      const reportFile = path.join(root, packagePath, "artifacts", "implementation.md");
      mkdirSync(path.dirname(reportFile), { recursive: true });
      writeFileSync(reportFile, "# Release acceptance\n\nThe public probe is the delivery target.\n");
      // The probe below commits repo Git directly, so the daemon must finish publishing this cut first;
      // otherwise the two HEAD writers race and git dies with `cannot lock ref 'HEAD'`.
      const probePublication = await run(root, userRoot, ["doc", "sync", "--submit", "--task", taskId], worker);
      await settle(root, userRoot, String(probePublication.opId), worker);

      // The code delivery belongs to the task's bound checkout; ledger publication uses the center checkout.
      const workerRoot = path.join(root, ".worktrees", taskId);
      mkdirSync(path.join(workerRoot, "scripts"), { recursive: true });
      writeFileSync(path.join(workerRoot, "scripts", "release-acc-probe.mjs"), 'export const probe = "chain";\n');
      git(workerRoot, "add", "scripts/release-acc-probe.mjs");
      git(workerRoot, "commit", "--quiet", "-m", "release acceptance probe script");
      const commitSha = git(workerRoot, "rev-parse", "HEAD");
      writeCloseout(root, packagePath, `The chain fixture is complete at ${commitSha}.`);
      const submitted = await run(root, userRoot, ["task", "submit", taskId, "--execution-id", executionId], worker);
      await settle(root, userRoot, String(submitted.opId), worker);
      git(root, "merge", "--no-ff", "--quiet", "-m", "merge release acceptance delivery", taskId);
      const mergeCommitSha = git(root, "rev-parse", "HEAD");
      git(root, "update-ref", "refs/remotes/origin/main", mergeCommitSha);
      await run(
        root,
        userRoot,
        ["task", "annotate", taskId, "--execution-id", executionId, "--note", `merge_commit_sha:${mergeCommitSha}`],
        worker,
      );
      mkdirSync(path.join(root, packagePath, "artifacts", "reports"), { recursive: true });
      writeFileSync(
        path.join(root, packagePath, "artifacts", "reports", "release-acc-approved.md"),
        "# Review review-release-acc-approved\n\nIndependent reviewer approved the chain fixture.\n",
      );
      const reviewed = await run(
        root,
        userRoot,
        [
          "task",
          "review-execution",
          taskId,
          "--execution-id",
          executionId,
          "--review-id",
          "review-release-acc-approved",
          "--json-input",
          JSON.stringify({
            verdict: "approved",
            reason: "Independent reviewer approved the chain fixture.",
            evidenceChecked: ["scripts/release-acc-probe.mjs"],
            findings: [],
            resolutions: [],
          }),
        ],
        reviewer,
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      const reviewDigest = String(reviewed.reviewDigest ?? ""),
        contentDigest = String(reviewed.contentDigest ?? "");
      assert.match(reviewDigest, /^sha256:/u, JSON.stringify(reviewed));
      assert.match(contentDigest, /^sha256:/u, JSON.stringify(reviewed));
      const completed = await run(root, userRoot, ["task", "complete", taskId, "--consent"], worker);
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));
      const shown = await run(root, userRoot, ["task", "show", taskId]),
        evidence = JSON.parse(String(shown.evidence)) as { task: { status: string } };
      assert.equal(evidence.task.status, "done");

      // Actor attribution: the executor and the reviewer are distinct authenticated principals in the ledger.
      const events = reader.read().events,
        started = events.find(
          (event) => event.type === "execution_started" && event.payload.execution?.executionId === executionId,
        ),
        review = events.find((event) => event.type === "review_recorded");
      const submittedCut = events.find(
        (event) => event.type === "execution_submitted" && event.payload.execution.executionId === executionId,
      );
      assert.equal(submittedCut?.type, "execution_submitted");
      if (submittedCut?.type !== "execution_submitted") throw new Error("missing code submission");
      assert.equal(submittedCut.payload.execution.submission?.commitSha, commitSha);
      assert.ok(submittedCut.payload.execution.submission?.deliverables.includes("scripts/release-acc-probe.mjs"));
      assert.ok(started, "execution_started must be in the canonical ledger");
      assert.deepEqual(started.actor, {
        executor: { kind: "agent", id: "release-worker" },
        principal: { personId: "owner" },
      });
      assert.ok(review, "review_recorded must be in the canonical ledger");
      assert.deepEqual(review.actor, {
        executor: { kind: "agent", id: "release-reviewer" },
        principal: { personId: "reviewer" },
      });
      context.diagnostic(JSON.stringify({ schema: "release-acceptance-chain/v1", taskId, executionId, commitSha }));
    } finally {
      await stopDaemon(root, userRoot);
      await reader.drain();
      removeTempRepository(parent);
    }
  });

  test("release acceptance: changes_requested rework keeps both same-named reports and completes on the second round", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-release-acc-rework-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "release-acc-rework",
      taskId = "task-release-acc-rework",
      firstExecutionId = "execution-release-acc-rework-1",
      secondExecutionId = "execution-release-acc-rework-2",
      worker = "agent:release-worker",
      reviewer = "agent:release-reviewer",
      firstBody = "# Rework report\n\nFirst execution finding.\n",
      secondBody = "# Rework report\n\nSecond execution finding after the returned review.\n";
    initialize(root);
    seedSettingsEvent({ rootDir: root, repoId });
    const reader = makeTaskEventReader({ rootDir: root, repoId });
    try {
      await startDaemon(root, userRoot);
      await run(root, userRoot, ["daemon", "repo", "register", "--repo-id", repoId, "--root", root, "--no-link"]);
      await run(root, userRoot, ["settings", "update", "--closeout-profile", "strict"]);
      const created = await run(root, userRoot, [
          "task",
          "create",
          "--id",
          taskId,
          "--admin",
          "--title",
          "Release Acceptance Rework",
          "--preset",
          "docs-task",
        ]),
        packagePath = String(created.workspacePackagePath),
        reportLogical = `${packagePath}/artifacts/reports/implementation.md`,
        reportLedgerLogical = reportLogical.replace(/^harness\//u, ""),
        reportFile = path.join(root, reportLogical);
      assert.equal(created.status, "accepted_durable", JSON.stringify(created));
      await settle(root, userRoot, String(created.opId));
      writeFileSync(path.join(root, packagePath, "task_plan.md"), realizedPlan("Release Acceptance Rework"));
      await run(root, userRoot, ["doc", "sync", "--submit", "--path", `${packagePath}/task_plan.md`]);
      await run(root, userRoot, [
        "fact",
        "record",
        "--task",
        taskId,
        "--statement",
        "The rework fixture publishes one report basename across two returned executions.",
        "--source",
        `test:${taskId}`,
      ]);
      writeCloseout(root, packagePath, "First round.", "已知缺口：The report needs a second execution.");
      mkdirSync(path.dirname(reportFile), { recursive: true });
      await run(root, userRoot, ["task", "start", taskId, "--execution-id", firstExecutionId], worker);
      writeFileSync(reportFile, firstBody);
      const firstPublication = await run(root, userRoot, ["doc", "sync", "--submit", "--task", taskId], worker);
      assert.equal(
        ((await settle(root, userRoot, String(firstPublication.opId), worker)).git as { state: string }).state,
        "verified",
      );
      const firstCommit = git(root, "rev-parse", "HEAD");
      writeCloseout(
        root,
        packagePath,
        `First round: artifact:${reportLedgerLogical}@${firstPublication.revision}`,
        "已知缺口：The report needs a second execution.",
      );
      await run(root, userRoot, ["task", "submit", taskId, "--execution-id", firstExecutionId], worker);
      const firstSubmission = reader
        .read()
        .events.find(
          (event) => event.type === "execution_submitted" && event.payload.execution.executionId === firstExecutionId,
        );
      assert.ok(firstSubmission?.type === "execution_submitted");
      assert.ok(
        firstSubmission.payload.execution.submission?.knownGaps.includes(
          "已知缺口：The report needs a second execution.",
        ),
      );
      writeFileSync(
        path.join(root, packagePath, "artifacts", "reports", "release-acc-rework.md"),
        "# Review review-release-acc-rework\n\nThe report needs a second execution.\n",
      );
      const returned = await run(
        root,
        userRoot,
        [
          "task",
          "review-execution",
          taskId,
          "--execution-id",
          firstExecutionId,
          "--review-id",
          "review-release-acc-rework",
          "--json-input",
          JSON.stringify({
            verdict: "changes_requested",
            reason: "The report needs a second execution.",
            evidenceChecked: [reportLogical],
            findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
            resolutions: [],
          }),
        ],
        reviewer,
      );
      assert.equal(returned.outcome, "applied", JSON.stringify(returned));
      // dec_E369B861 CH3: the adverse verdict itself reopens the second round; the manual return
      // command retired with the corridor.
      const afterReturn = JSON.parse(String((await run(root, userRoot, ["task", "show", taskId])).evidence)) as {
        task: { status: string; iteration: number };
      };
      assert.equal(afterReturn.task.status, "active");
      assert.equal(afterReturn.task.iteration, 1, "the adverse verdict opens the second round");

      await run(root, userRoot, ["task", "start", taskId, "--execution-id", secondExecutionId], worker);
      await run(
        root,
        userRoot,
        [
          "task",
          "respond-review",
          taskId,
          "--execution-id",
          secondExecutionId,
          "--json-input",
          JSON.stringify({
            responses: [
              {
                reviewId: "review-release-acc-rework",
                findingId: "fixture-finding",
                disposition: "adopt",
                rationale: "The second execution addresses the blocking fixture finding.",
              },
            ],
          }),
        ],
        worker,
      );
      writeFileSync(reportFile, secondBody);
      writeCloseout(root, packagePath, "The second execution addressed the returned review.");
      const secondPublication = await run(root, userRoot, ["doc", "sync", "--submit", "--task", taskId], worker);
      assert.equal(secondPublication.status, "accepted_durable", JSON.stringify(secondPublication));
      await settle(root, userRoot, String(secondPublication.opId), worker);
      assert.deepEqual(gitBytes(root, `HEAD:${reportLogical}`), Buffer.from(secondBody));
      assert.deepEqual(gitBytes(root, `${firstCommit}:${reportLogical}`), Buffer.from(firstBody));

      const firstEvent = reader.readEvent(String(firstPublication.opId)),
        secondEvent = reader.readEvent(String(secondPublication.opId));
      assert.equal(firstEvent?.schema, "doc-event/v1");
      assert.equal(secondEvent?.schema, "doc-event/v1");
      if (firstEvent?.schema === "doc-event/v1" && secondEvent?.schema === "doc-event/v1") {
        const firstClaim = firstEvent.payload.changes.find((change) => change.path === reportLedgerLogical)?.candidate,
          secondClaim = secondEvent.payload.changes.find((change) => change.path === reportLedgerLogical)?.candidate;
        assert.ok(firstClaim && secondClaim, "both rounds must carry content claims");
        assert.notEqual(firstClaim.sha256, secondClaim.sha256);
        assert.deepEqual(Buffer.from(reader.readContentBlob(firstClaim.sha256) ?? []), Buffer.from(firstBody));
        assert.deepEqual(Buffer.from(reader.readContentBlob(secondClaim.sha256) ?? []), Buffer.from(secondBody));
        assert.equal(firstEvent.payload.executionId, firstExecutionId);
        assert.equal(secondEvent.payload.executionId, secondExecutionId);
      }
      writeCloseout(root, packagePath, `Second round: artifact:${reportLedgerLogical}@${secondPublication.revision}`);
      await run(root, userRoot, ["task", "submit", taskId, "--execution-id", secondExecutionId], worker);
      const secondSubmission = reader
        .read()
        .events.find(
          (event) => event.type === "execution_submitted" && event.payload.execution.executionId === secondExecutionId,
        );
      assert.ok(secondSubmission?.type === "execution_submitted");
      assert.ok(!secondSubmission.payload.execution.submission?.knownGaps.some((gap) => gap.includes("已知缺口")));
      writeFileSync(
        path.join(root, packagePath, "artifacts", "reports", "release-acc-rework-2.md"),
        "# Review review-release-acc-rework-2\n\nThe second execution satisfied the requested changes.\n",
      );
      const approved = await run(
        root,
        userRoot,
        [
          "task",
          "review-execution",
          taskId,
          "--execution-id",
          secondExecutionId,
          "--review-id",
          "review-release-acc-rework-2",
          "--json-input",
          JSON.stringify({
            verdict: "approved",
            reason: "The second execution satisfied the requested changes.",
            evidenceChecked: [reportLogical],
            findings: [],
            resolutions: [],
          }),
        ],
        reviewer,
      );
      assert.equal(approved.outcome, "applied", JSON.stringify(approved));
      await run(root, userRoot, ["task", "complete", taskId, "--execution-id", secondExecutionId, "--consent"], worker);
      const evidence = JSON.parse(String((await run(root, userRoot, ["task", "show", taskId])).evidence)) as {
        task: { status: string };
      };
      assert.equal(evidence.task.status, "done");
      context.diagnostic(JSON.stringify({ schema: "release-acceptance-rework/v1", taskId }));
    } finally {
      await stopDaemon(root, userRoot);
      await reader.drain();
      removeTempRepository(parent);
    }
  });

  test("release acceptance: JSON, PDF and binary artifacts publish byte-exact, raw PNGs ride doc sync, and survive backup drills", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-release-acc-artifacts-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "release-acc-artifacts",
      taskId = "task-release-acc-artifacts",
      executionId = "execution-release-acc-artifacts",
      worker = "agent:release-worker";
    initialize(root);
    seedSettingsEvent({ rootDir: root, repoId });
    const reader = makeTaskEventReader({ rootDir: root, repoId });
    try {
      await startDaemon(root, userRoot);
      await run(root, userRoot, ["daemon", "repo", "register", "--repo-id", repoId, "--root", root, "--no-link"]);
      const created = await run(root, userRoot, [
          "task",
          "create",
          "--id",
          taskId,
          "--admin",
          "--title",
          "Release Acceptance Artifacts",
          "--preset",
          "docs-task",
        ]),
        packagePath = String(created.workspacePackagePath);
      assert.equal(created.status, "accepted_durable", JSON.stringify(created));
      await settle(root, userRoot, String(created.opId));
      writeFileSync(path.join(root, packagePath, "task_plan.md"), realizedPlan("Release Acceptance Artifacts"));
      await run(root, userRoot, ["doc", "sync", "--submit", "--path", `${packagePath}/task_plan.md`]);
      const artifactFact = await run(root, userRoot, [
        "fact",
        "record",
        "--task",
        taskId,
        "--statement",
        "The artifact fixture publishes JSON, PDF and binary bytes through the real CLI.",
        "--source",
        `test:${taskId}`,
      ]);
      await run(root, userRoot, ["task", "start", taskId, "--execution-id", executionId], worker);

      const metricsJson = Buffer.from(`${JSON.stringify({ runs: [1, 2, 3], verdict: "green" }, null, 2)}\n`),
        evidencePdf = Buffer.concat([
          Buffer.from("%PDF-1.7\n"),
          Buffer.from([0xff, 0xd8, 0x00, 0x1a, 0x80, 0x0d, 0x0a]),
          Buffer.from("\n%%EOF\n"),
        ]),
        traceBin = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x0d, 0x0a, 0x80, 0x00, 0x7f]),
        cases = [
          { source: "release-metrics.json", destination: "artifacts/metrics.json", bytes: metricsJson },
          { source: "release-evidence.pdf", destination: "artifacts/evidence/evidence.pdf", bytes: evidencePdf },
          { source: "release-trace.bin", destination: "artifacts/trace.bin", bytes: traceBin },
        ];
      for (const { source, destination, bytes } of cases) {
        writeFileSync(path.join(root, source), bytes);
        const added = await run(
          root,
          userRoot,
          ["task", "artifact", "add", taskId, "--source", source, "--destination", destination],
          worker,
        );
        assert.equal(added.outcome, "applied", `${destination}: ${JSON.stringify(added)}`);
        const settledAdd = await settle(root, userRoot, String(added.opId), worker);
        assert.equal((settledAdd.git as { state: string }).state, "verified", `${destination}: git`);
        assert.equal((settledAdd.worktree as { state: string }).state, "verified", `${destination}: worktree`);
        const logical = String(added.destination);
        assert.equal(logical, `${packagePath}/${destination}`, "the artifact keeps its real filename");
        assert.deepEqual(readFileSync(path.join(root, ...logical.split("/"))), bytes);
        assert.deepEqual(gitBytes(root, `HEAD:${logical}`), bytes);
        const event = reader.readEvent(String(added.opId));
        assert.equal(event?.schema, "doc-event/v1", `${destination}: must enter a doc event`);
        if (event?.schema === "doc-event/v1") {
          const claim = event.payload.changes.find(
            (change) => change.path === logical.replace(/^harness\//u, ""),
          )?.candidate;
          assert.ok(claim, `${destination}: content claim`);
          assert.deepEqual([claim.sha256, claim.size], [sha256Bytes(bytes), bytes.byteLength]);
          assert.deepEqual(Buffer.from(reader.readContentBlob(claim.sha256) ?? []), bytes);
          assert.equal(event.payload.executionId, executionId, `${destination}: bound to the publishing execution`);
        }
      }

      // Routing: a raw file dropped under the task artifacts tree is directly eligible and published by doc sync.
      const unroutedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
        unroutedLogical = `${packagePath}/artifacts/unrouted.png`;
      writeFileSync(path.join(root, unroutedLogical), unroutedBytes);
      const status = await run(root, userRoot, ["doc", "status", "--task", taskId], worker),
        rows = docStatusRows(status),
        unrouted = rows.find((row) => String(row.path) === unroutedLogical);
      context.diagnostic(`release-acc-doc-status=${JSON.stringify(rows)}`);
      assert.ok(unrouted, `doc status must see the dropped artifact, saw ${JSON.stringify(rows)}`);
      assert.equal(unrouted.state, "eligible");
      assert.equal(unrouted.reason ?? null, null);
      const synced = await runMaybe(root, userRoot, ["doc", "sync", "--submit", "--task", taskId], worker);
      assert.equal(synced.status, 0, `doc sync must publish the raw artifact: ${synced.stdout}`);
      const syncedReceipt = JSON.parse(synced.stdout) as Record<string, unknown>;
      assert.equal(syncedReceipt.outcome, "applied", synced.stdout);
      const settledSync = await settle(root, userRoot, String(syncedReceipt.opId), worker);
      assert.equal((settledSync.git as { state: string }).state, "verified", "doc sync git cut");
      assert.equal((settledSync.worktree as { state: string }).state, "verified", "doc sync worktree");
      assert.equal(gitHasPath(root, `HEAD:${unroutedLogical}`), true, "doc sync directly publishes the raw artifact");

      // Collision: republishing a destination with different bytes is refused; identical bytes replay.
      writeFileSync(
        path.join(root, "release-evidence-v2.pdf"),
        Buffer.concat([evidencePdf, Buffer.from("%PDF-appended")]),
      );
      const collision = await runMaybe(
        root,
        userRoot,
        [
          "task",
          "artifact",
          "add",
          taskId,
          "--source",
          "release-evidence-v2.pdf",
          "--destination",
          "artifacts/evidence/evidence.pdf",
        ],
        worker,
      );
      assert.notEqual(collision.status, 0, "a different-bytes republish must be refused");
      assert.equal((JSON.parse(collision.stdout) as { code?: string }).code, "artifact_collision", collision.stdout);
      const replay = await runMaybe(
        root,
        userRoot,
        [
          "task",
          "artifact",
          "add",
          taskId,
          "--source",
          "release-evidence.pdf",
          "--destination",
          "artifacts/evidence/evidence.pdf",
        ],
        worker,
      );
      assert.equal(replay.status, 0, `same-bytes republish must replay: ${replay.stdout}`);

      // Backup and drill-restore through the real offline CLI.
      const backupDir = path.join(parent, "release-backup"),
        restoredRoot = path.join(parent, "restored-repo"),
        restoredUserRoot = path.join(parent, "restored-user"),
        backup = await runOffline(root, userRoot, ["backup", backupDir, "--json"]);
      assert.equal(backup.ok, true, JSON.stringify(backup));
      assert.equal(backup.schema, "ledger-backup-receipt/v1");
      const manifest = JSON.parse(readFileSync(String(backup.manifestPath), "utf8")) as {
          files: readonly { path: string }[];
        },
        manifestPaths = manifest.files.map(({ path: held }) => held).join("\n");
      for (const { destination } of cases)
        assert.match(manifestPaths, new RegExp(destination.replace(/^artifacts\//u, ""), "u"));
      const drill = await runOffline(root, userRoot, [
        "restore",
        "--drill",
        backupDir,
        "--shadow-parent",
        path.join(parent, "drills"),
        "--json",
      ]);
      assert.equal(drill.ok, true, JSON.stringify(drill));
      const shadowRoot = String(drill.shadowRoot);
      for (const { destination, bytes } of cases) {
        const restored = readFileSync(path.join(shadowRoot, packagePath, destination));
        assert.deepEqual(restored, bytes, `${destination}: drill restore must return the original bytes`);
      }
      const restored = await runOffline(root, restoredUserRoot, ["restore", backupDir, "--to", restoredRoot, "--json"]);
      assert.equal(restored.ok, true, JSON.stringify(restored));
      assert.equal((restored.registration as { repoId: string }).repoId, repoId);
      await startDaemon(restoredRoot, restoredUserRoot);
      const rebound = await run(restoredRoot, restoredUserRoot, [
        "init",
        "--repo-id",
        repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ]);
      assert.equal(rebound.ok, true, JSON.stringify(rebound));
      const restoredTask = await run(restoredRoot, restoredUserRoot, ["task", "show", taskId]),
        restoredFacts = await run(restoredRoot, restoredUserRoot, [
          "fact",
          "show",
          "--id",
          String(JSON.parse(String(artifactFact.evidence)).factId),
        ]);
      assert.match(String(restoredTask.evidence), new RegExp(`"taskId":"${taskId}"`, "u"));
      assert.match(JSON.stringify(restoredFacts), /artifact fixture/u);
      context.diagnostic(JSON.stringify({ schema: "release-acceptance-artifacts/v1", taskId, backupDir, shadowRoot }));
    } finally {
      await stopDaemon(root, userRoot);
      await stopDaemon(path.join(parent, "restored-repo"), path.join(parent, "restored-user"));
      await reader.drain();
      removeTempRepository(parent);
    }
  });

  test("release acceptance: a relative artifact source names the caller's file, and an oversized one reports its real reason", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-release-acc-artifact-source-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "release-acc-artifact-source",
      taskId = "task-release-acc-artifact-source",
      // A task worktree is a subdirectory of the registered root, so the same relative path names a
      // different file in each; the caller's directory is the one the command must honour.
      worktree = path.join(root, ".worktrees", taskId),
      worker = "agent:release-worker";
    initialize(root);
    writeFileSync(path.join(root, ".gitignore"), "harness/\n.worktrees/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "--quiet", "-m", "release acceptance artifact source exclusions");
    seedSettingsEvent({ rootDir: root, repoId });
    const reader = makeTaskEventReader({ rootDir: root, repoId });
    try {
      await startDaemon(root, userRoot);
      await run(root, userRoot, ["daemon", "repo", "register", "--repo-id", repoId, "--root", root, "--no-link"]);
      const created = await run(root, userRoot, [
          "task",
          "create",
          "--id",
          taskId,
          "--admin",
          "--title",
          "Release Acceptance Artifact Source",
          "--preset",
          "docs-task",
        ]),
        packagePath = String(created.workspacePackagePath);
      assert.equal(created.status, "accepted_durable", JSON.stringify(created));
      await settle(root, userRoot, String(created.opId));
      writeFileSync(path.join(root, packagePath, "task_plan.md"), realizedPlan("Release Acceptance Artifact Source"));
      await run(root, userRoot, ["doc", "sync", "--submit", "--path", `${packagePath}/task_plan.md`]);
      await run(
        root,
        userRoot,
        ["task", "start", taskId, "--execution-id", "execution-release-acc-artifact-source"],
        worker,
      );

      // The worktree holds both probe files; the registered root holds neither of these names.
      const probeRoot = path.join(worktree, "artifacts-probe"),
        smallBytes = Buffer.from(`# Worktree-only probe\n\n${taskId}\n`),
        smallName = "artifacts-probe/small.md",
        oversizedName = "artifacts-probe/oversized.bin";
      mkdirSync(probeRoot, { recursive: true });
      writeFileSync(path.join(worktree, smallName), smallBytes);
      writeFileSync(path.join(worktree, oversizedName), "");
      truncateSync(path.join(worktree, oversizedName), RAW_ARTIFACT_MAX_BYTES + 1);

      // A worker names its own worktree with --root; the relative source belongs to that workspace.
      const added = await run(
        worktree,
        userRoot,
        ["task", "artifact", "add", taskId, "--source", smallName, "--destination", "artifacts/probe.md"],
        worker,
      );
      assert.equal(added.outcome, "applied", JSON.stringify(added));
      const logical = String(added.destination);
      assert.equal(logical, `${packagePath}/artifacts/probe.md`);
      await settle(root, userRoot, String(added.opId), worker);
      assert.deepEqual(
        readFileSync(path.join(root, ...logical.split("/"))),
        smallBytes,
        "the selected worktree's bytes are the ones published",
      );

      // The oversized source in that same worktree is refused for its size, not for a path that
      // resolves under the center root and is missing there.
      const refused = await runMaybe(
        worktree,
        userRoot,
        ["task", "artifact", "add", taskId, "--source", oversizedName, "--destination", "artifacts/oversized.bin"],
        worker,
      );
      assert.notEqual(refused.status, 0, "an oversized source must be refused");
      const receipt = JSON.parse(refused.stdout) as { readonly code?: string; readonly outcome?: string };
      assert.equal(receipt.code, "artifact_too_large", `${refused.stdout}\n${refused.stderr}`);
      assert.notEqual(receipt.outcome, "applied");
      assert.equal(
        existsSync(path.join(root, packagePath, "artifacts", "oversized.bin")),
        false,
        "a refused source must not appear as an accepted artifact",
      );
      context.diagnostic(JSON.stringify({ schema: "release-acceptance-artifact-source/v1", taskId, worktree }));
    } finally {
      await stopDaemon(root, userRoot);
      await reader.drain();
      removeTempRepository(parent);
    }
  });

  test("release acceptance: a fresh custom Artifact kind runs its file/folder lifecycle with Git-bound publication", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-release-acc-entity-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "release-acc-entity",
      customKind = "release-runbook";
    initialize(root);
    seedSettingsEvent({ rootDir: root, repoId });
    const reader = makeTaskEventReader({ rootDir: root, repoId });
    try {
      await startDaemon(root, userRoot);
      await run(root, userRoot, ["daemon", "repo", "register", "--repo-id", repoId, "--root", root, "--no-link"]);
      // A manually initialized fixture has no vertical declaration yet; the supported CLI materializes it.
      await run(root, userRoot, ["migrate", "vertical-declaration"]);
      const kindDeclaration = {
        id: customKind,
        entityType: "artifact",
        idPrefix: "RLB",
        display: { singular: "Release Runbook", plural: "Release Runbooks" },
        descriptorSchemaRef: "schema://artifact-descriptor",
        store: { pathTemplate: "entities/release-runbooks/{id}.json" },
        locatorKinds: ["repository-path"],
      };
      // Kind authoring is the same CLI surface an Agent uses on deli-ai-lab: one declaration file,
      // read by the CLI and submitted through the center's own `vertical-kind-upsert` action. The
      // declaration is workspace-relative like every other --from-file input; an outside path is
      // rejected before the daemon sees it.
      const kindFile = "release-runbook-kind.json";
      writeFileSync(path.join(root, kindFile), `${JSON.stringify(kindDeclaration, null, 2)}\n`);
      const upserted = await run(root, userRoot, [
        "vertical",
        "kind",
        "upsert",
        "--from-file",
        kindFile,
        "--expected-version",
        "0",
      ]);
      assert.ok(String(upserted.opId ?? "").length > 0, `upsert must be accepted: ${JSON.stringify(upserted)}`);
      // The write surface addresses a kind by its stable opaque ref; the read surface also accepts the id.
      const kindRef = (JSON.parse(String(upserted.evidence)) as { kindRef: string }).kindRef;
      assert.match(kindRef, /^entity-kind\/KND-[a-f0-9]{32}$/u, String(upserted.evidence));
      await shared.grantArtifactKindScopes(repoId, kindRef);
      context.diagnostic(`release-acc-kind-upsert=${JSON.stringify(upserted)}`);

      const sourcePath = "release-acc-sources/deploy-guide",
        absoluteSource = path.join(root, sourcePath),
        readmeBytes = "# Deploy guide\n\nRelease acceptance custom-kind material.\n",
        dataBytes = Buffer.from(`${JSON.stringify({ service: "edge", replicas: 2 }, null, 2)}\n`),
        binaryBytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x0d, 0x0a, 0x80, 0x00, 0x7f]);
      mkdirSync(path.join(absoluteSource, "blobs"), { recursive: true });
      mkdirSync(path.join(absoluteSource, "reserved"), { recursive: true });
      writeFileSync(path.join(absoluteSource, "README.md"), readmeBytes);
      writeFileSync(path.join(absoluteSource, "data.json"), dataBytes);
      writeFileSync(path.join(absoluteSource, "blobs", "binary.bin"), binaryBytes);
      // Same HEAD-race guard as scenario 1: drain the daemon's ledger publication before committing.
      await settle(root, userRoot, String(upserted.opId));
      git(root, "add", sourcePath);
      git(root, "commit", "--quiet", "-m", "custom kind source");

      const imported = await run(root, userRoot, [
        "entity",
        "import",
        "--kind",
        kindRef,
        "--mode",
        "snapshot",
        "--locator",
        sourcePath,
        "--expected-version",
        "0",
      ]);
      assert.equal(imported.outcome, "applied", JSON.stringify(imported));
      const entityId = (JSON.parse(String(imported.evidence)) as { preview: { entityId: string } }).preview.entityId;
      assert.match(entityId, /^RLB-[a-f0-9]{32}$/u, entityId);
      const settledImport = await settle(root, userRoot, String(imported.opId));
      assert.equal((settledImport.git as { state: string }).state, "verified");
      assert.equal((settledImport.worktree as { state: string }).state, "verified");
      const contentRoot = `entities/release-runbooks/${entityId}`,
        held = (...segments: readonly string[]) => path.join(root, "harness", contentRoot, ...segments),
        importCommit = git(root, "rev-parse", "HEAD");
      assert.equal(readFileSync(held("README.md"), "utf8"), readmeBytes);
      assert.deepEqual(readFileSync(held("data.json")), dataBytes);
      assert.deepEqual(readFileSync(held("blobs", "binary.bin")), binaryBytes);
      assert.ok(statSync(held("reserved")).isDirectory(), "the empty directory must come back");
      assert.deepEqual(gitBytes(root, `HEAD:harness/${contentRoot}/blobs/binary.bin`), binaryBytes);
      assert.deepEqual(gitBytes(root, `HEAD:harness/${contentRoot}/README.md`), Buffer.from(readmeBytes));

      const retry = await run(root, userRoot, [
        "entity",
        "import",
        "--kind",
        kindRef,
        "--mode",
        "snapshot",
        "--locator",
        sourcePath,
        "--expected-version",
        "0",
      ]);
      assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));
      assert.equal(retry.opId, imported.opId, "a retry resolves through the source binding");

      const listed = await run(root, userRoot, ["entity", "list", customKind]),
        listEvidence = JSON.parse(String(listed.evidence)) as {
          kind: string;
          entities: ReadonlyArray<{ id: string }>;
        },
        entities = listEvidence.entities;
      assert.equal(listEvidence.kind, kindRef, "the read surface resolves the display id to the stable kind");
      assert.ok(
        entities.some(({ id }) => id === entityId),
        JSON.stringify(entities),
      );
      const got = await run(root, userRoot, ["entity", "get", customKind, "--id", entityId]),
        descriptor = (JSON.parse(String(got.evidence)) as { entity: { value?: { locator?: { value?: string } } } })
          .entity;
      assert.equal(descriptor.value?.locator?.value, sourcePath, JSON.stringify(descriptor));

      // The source goes away on disk and in Git; owned content must survive from the ledger alone.
      removeTempRepository(absoluteSource);
      git(root, "add", "-A", sourcePath);
      git(root, "commit", "--quiet", "-m", "remove the imported source");
      assert.deepEqual(readFileSync(held("blobs", "binary.bin")), binaryBytes);
      assert.deepEqual(readFileSync(held("README.md")), Buffer.from(readmeBytes));

      const importedRevision = Number(imported.revision),
        updated = await run(root, userRoot, [
          "entity",
          "update",
          kindRef,
          "--id",
          entityId,
          "--expected-version",
          String(importedRevision),
          "--title",
          "Release runbook, retitled",
        ]);
      assert.equal(updated.outcome, "applied", JSON.stringify(updated));
      await settle(root, userRoot, String(updated.opId));
      const descriptorFile = path.join(root, "harness", `${contentRoot}.json`);
      assert.match(readFileSync(descriptorFile, "utf8"), /Release runbook, retitled/u);

      const stale = await runMaybe(root, userRoot, [
        "entity",
        "update",
        kindRef,
        "--id",
        entityId,
        "--expected-version",
        String(importedRevision),
        "--title",
        "Stale fence",
      ]);
      assert.notEqual(stale.status, 0, "a stale fence must be refused");
      assert.equal((JSON.parse(stale.stdout) as { code?: string }).code, "revision_conflict", stale.stdout);

      const deleted = await run(root, userRoot, [
        "entity",
        "delete",
        kindRef,
        "--id",
        entityId,
        "--reason",
        "release acceptance retirement",
        "--expected-version",
        String(updated.revision),
      ]);
      assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
      await settle(root, userRoot, String(deleted.opId));
      assert.equal(existsSync(descriptorFile), false);
      assert.equal(existsSync(held("README.md")), false);
      assert.equal(existsSync(held("blobs", "binary.bin")), false);
      // Original historical content stays recoverable: Git history and the ledger's own objects.
      assert.deepEqual(gitBytes(root, `${importCommit}:harness/${contentRoot}/blobs/binary.bin`), binaryBytes);
      const importEvent = reader.readEvent(String(imported.opId)),
        manifest =
          importEvent?.schema === "entity-event/v1"
            ? (importEvent.payload.ownedContent as {
                bindings: readonly { path: string; contentSha256: string }[];
              })
            : null;
      assert.ok(manifest, "the import must have left its owned-content manifest");
      const binaryBinding = manifest.bindings.find(({ path: bound }) => bound === `${contentRoot}/blobs/binary.bin`);
      assert.ok(binaryBinding, JSON.stringify(manifest.bindings));
      assert.deepEqual(Buffer.from(reader.readContentBlob(binaryBinding.contentSha256) ?? []), binaryBytes);
      context.diagnostic(JSON.stringify({ schema: "release-acceptance-entity/v1", customKind, entityId }));
    } finally {
      await stopDaemon(root, userRoot);
      await reader.drain();
      removeTempRepository(parent);
    }
  });
});

describe("fact-supersedes-cli", () => {
  test("fact supersession CLI identifies the invalid field and preserves canonical admission", async (context) => {
    const fixture = setup();
    const record = ["fact", "record", "--statement", "Replacement observation", "--source", "test:supersession"];
    try {
      await register(fixture.root, fixture.userRoot, "fact-supersedes-cli");
      const first = await run(fixture.root, fixture.userRoot, [
        "fact",
        "record",
        "--statement",
        "Original observation",
        "--source",
        "test:original",
      ]);
      await published(fixture.root, fixture.userRoot, first);
      const factRef = `fact/${first.factId}`;
      const cases = [
        {
          name: "bare fact id",
          ref: String(first.factId),
          rationale: "Replaces the original.",
          field: "--supersedes",
          hint: "fact/F-12345678",
          code: "invalid_command",
        },
        {
          name: "other entity ref",
          ref: "task/task-example",
          rationale: "Replaces the original.",
          field: "--supersedes",
          hint: "fact/F-12345678",
          code: "invalid_command",
        },
        {
          name: "malformed canonical ref",
          ref: "fact/F-invalid",
          rationale: "Replaces the original.",
          field: "--supersedes",
          hint: "fact/F-12345678",
          code: "invalid_command",
        },
        {
          name: "empty rationale",
          ref: factRef,
          rationale: "",
          field: "--rationale",
          hint: "--rationale is required",
          code: "invalid_field",
        },
        {
          name: "excessive rationale",
          ref: factRef,
          rationale: "x".repeat(200),
          field: "--rationale",
          hint: "1-199",
          code: "invalid_field",
        },
      ];
      for (const scenario of cases) {
        await context.test(scenario.name, async () => {
          const result = await runMaybeInProcess(fixture.root, fixture.userRoot, [
            ...record,
            "--supersedes",
            scenario.ref,
            "--rationale",
            scenario.rationale,
          ]);
          assert.notEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
          const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
          console.log(`${scenario.name}: ${result.stdout.trim()}`);
          assert.equal(receipt.code, scenario.code);
          assert.ok(result.stdout.includes(scenario.field), result.stdout);
          assert.ok(result.stdout.includes(scenario.hint), result.stdout);
          assert.ok(result.stdout.includes("--rationale"), result.stdout);
          assert.ok(result.stdout.includes("Replaces the earlier observation."), result.stdout);
        });
      }
      await context.test("plain CLI renders the canonical correction", async () => {
        const result = await runMaybeInProcess(
          fixture.root,
          fixture.userRoot,
          [...record, "--supersedes", String(first.factId), "--rationale", "Replaces the original."],
          { json: false },
        );
        assert.notEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
        console.log(`plain CLI stderr: ${result.stderr.trim()}`);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /--supersedes fact\/F-12345678/u);
        assert.match(result.stderr, /--rationale "Replaces the earlier observation\."/u);
      });
      await context.test("ordinary record parameter errors do not suggest supersession", async () => {
        const result = await runMaybeInProcess(fixture.root, fixture.userRoot, [...record, "--confidence", "wrong"], {
          json: false,
        });
        assert.notEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
        console.log(`ordinary record stderr: ${result.stderr.trim()}`);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /--confidence/u);
        assert.match(result.stderr, /one of low, medium, high/u);
        assert.doesNotMatch(
          result.stderr,
          /--supersedes|--rationale|Updated observation|Replaces the earlier observation/u,
        );
      });
      await context.test("canonical ref remains successful at the rationale length boundary", async () => {
        const before = await run(fixture.root, fixture.userRoot, ["fact", "show", String(first.factId)]);
        assert.equal((JSON.parse(String(before.evidence)) as { fact: { state: string } }).fact.state, "standing");
        const accepted = await run(fixture.root, fixture.userRoot, [
          ...record,
          "--supersedes",
          factRef,
          "--rationale",
          "x".repeat(199),
        ]);
        console.log(`canonical ref: ${JSON.stringify(accepted)}`);
        assert.equal(accepted.outcome, "applied");
        assert.equal(accepted.status, "accepted_durable");
        await published(fixture.root, fixture.userRoot, accepted);
        const after = await run(fixture.root, fixture.userRoot, ["fact", "show", String(first.factId)]);
        assert.equal((JSON.parse(String(after.evidence)) as { fact: { state: string } }).fact.state, "superseded_fact");
      });
    } finally {
      await stop(fixture.root, fixture.userRoot);
    }
  });

  test("semantic sources and agent execution cross the daemon before transport-bound human review completes", async () => {
    const fixture = setup(),
      taskId = "task-executor-axis",
      executionId = "exec-executor-axis",
      reviewId = "review-executor-axis";

    assert.equal((await run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
    await register(fixture.root, fixture.userRoot, "executor-axis");
    assert.equal(
      (await run(fixture.root, fixture.userRoot, ["settings", "update", "--closeout-profile", "strict"])).outcome,
      "applied",
    );
    const created = await run(fixture.root, fixture.userRoot, [
      "task",
      "create",
      "--id",
      taskId,
      "--admin",
      "--title",
      "Executor Axis",
      "--preset",
      "standard-task",
    ]);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    assert.equal(
      (
        await run(fixture.root, fixture.userRoot, [
          "fact",
          "record",
          "--task",
          taskId,
          "--statement",
          "The executor and review actor axes remain distinct across the daemon.",
          "--source",
          "test:executor-axis",
        ])
      ).outcome,
      "applied",
    );
    const packagePath = String(created.workspacePackagePath),
      closeoutPath = `${packagePath}/closeout.md`;
    const planPath = `${packagePath}/task_plan.md`;
    writeFileSync(path.join(fixture.root, planPath), realizedTaskPlan("Executor Axis"));
    assert.equal(
      (await run(fixture.root, fixture.userRoot, ["doc", "sync", "--submit", "--path", planPath])).outcome,
      "applied",
    );

    assert.equal(
      (
        await run(
          fixture.root,
          fixture.userRoot,
          ["task", "start", taskId, "--execution-id", executionId],
          "agent:claude-code",
        )
      ).outcome,
      "applied",
    );
    writeFileSync(
      path.join(fixture.root, packagePath, "artifacts", "executor-axis.txt"),
      "Executor and review actor axes remain distinct.\n",
    );
    const closeoutSync = await run(
      fixture.root,
      fixture.userRoot,
      ["doc", "sync", "--submit", "--task", taskId],
      "agent:claude-code",
    );
    assert.equal(closeoutSync.outcome, "applied");
    await published(fixture.root, fixture.userRoot, closeoutSync);
    const deliveryRoot = path.join(fixture.root, ".worktrees", taskId);
    writeFileSync(path.join(deliveryRoot, "README.md"), "# Executor axis implementation\n");
    git(deliveryRoot, "add", "README.md");
    git(deliveryRoot, "commit", "--quiet", "-m", "executor axis implementation");
    const deliveryCommit = git(deliveryRoot, "rev-parse", "HEAD");
    writeFileSync(
      path.join(fixture.root, closeoutPath),
      `# Closeout\n\n## Summary\n\nExecutor attribution restored at ${deliveryCommit}.\n\n` +
        "## Verification\n\nEnd-to-end daemon flow.\n\n## Residual Risk\n\nNone.\n\n" +
        "## Same Mechanism Elsewhere\n\nNot applicable to this fixture.\n",
    );
    assert.equal(
      (
        await run(
          fixture.root,
          fixture.userRoot,
          ["task", "submit", taskId, "--execution-id", executionId],
          "agent:claude-code",
        )
      ).outcome,
      "applied",
    );
    writeFileSync(
      path.join(fixture.root, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Human review accepted the agent execution.",
        evidenceChecked: ["end-to-end daemon flow"],
        findings: [],
        resolutions: [],
      }),
    );
    mkdirSync(path.join(fixture.root, packagePath, "artifacts", "reports"), { recursive: true });
    writeFileSync(
      path.join(fixture.root, packagePath, "artifacts", "reports", "executor-axis.md"),
      "# Review review-executor-axis\n\nHuman review accepted the agent execution.\n",
    );
    const reviewed = await run(fixture.root, fixture.userRoot, [
      "task",
      "review-execution",
      taskId,
      "--execution-id",
      executionId,
      "--review-id",
      reviewId,
      "--from-file",
      "review.json",
    ]);
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    git(fixture.root, "update-ref", "refs/remotes/origin/main", deliveryCommit);
    assert.equal(
      (
        await run(fixture.root, fixture.userRoot, [
          "task",
          "annotate",
          taskId,
          "--execution-id",
          executionId,
          "--note",
          `merge_commit_sha:${deliveryCommit}`,
        ])
      ).outcome,
      "applied",
    );
    assert.equal(
      (await run(fixture.root, fixture.userRoot, ["task", "complete", taskId, "--consent"])).outcome,
      "applied",
    );

    const shown = await run(fixture.root, fixture.userRoot, ["task", "show", taskId]),
      snapshot = JSON.parse(String(shown.evidence)) as {
        task: { status: string; createdBy: unknown };
        executions: { actor: unknown }[];
        reviews: { actor: unknown }[];
      };
    assert.equal(snapshot.task.status, "done");
    assert.deepEqual(snapshot.task.createdBy, { principal: { personId: "owner" }, executor: null });
    assert.deepEqual(snapshot.executions[0]?.actor, {
      principal: { personId: "owner" },
      executor: { kind: "agent", id: "claude-code" },
    });
    assert.deepEqual(snapshot.reviews[0]?.actor, { principal: { personId: "owner" }, executor: null });
    const sourceTaskCreated = await run(
      fixture.root,
      fixture.userRoot,
      ["task", "create", "--id", "task-source", "--admin", "--title", "Source"],
      "agent:codex",
    );
    assert.equal(sourceTaskCreated.outcome, "applied");
    const sourceTask = JSON.parse(
      String((await run(fixture.root, fixture.userRoot, ["task", "show", "task-source"])).evidence),
    ) as { task: { createdBy: unknown } };
    assert.deepEqual(sourceTask.task.createdBy, {
      principal: { personId: "owner" },
      executor: { kind: "agent", id: "codex" },
    });
    writeFileSync(path.join(fixture.root, "artifact.md"), "# Artifact\n", "utf8");
    assert.equal(
      (
        await run(fixture.root, fixture.userRoot, [
          "task",
          "artifact",
          "add",
          "task-source",
          "--source",
          "artifact.md",
          "--destination",
          "artifacts/proof.md",
        ])
      ).outcome,
      "applied",
    );
    assert.equal(
      (await run(fixture.root, fixture.userRoot, ["relation", "list", "--source", "task/task-source"])).outcome,
      "applied",
    );
  });
});

describe("explain-help-overlay", () => {
  const assert = __m2_assert;
  const mkdirSync = __m2_mkdirSync;
  const writeFileSync = __m2_writeFileSync;
  const path = __m2_path;

  let realm!: Awaited<ReturnType<typeof spawnKeycloak>>;
  before(async () => {
    realm = await spawnKeycloak();
    await realm.control({ op: "account", personId: "owner" });
    await realm.control({
      op: "permit",
      personId: "owner",
      resource: "explain-help-overlay",
      actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
    });
  });
  after(() => realm?.close());

  const repoId = "explain-help-overlay";

  const repetitions = Number(process.env.FLEET_STRESS_EXPLAIN_REPETITIONS ?? 1);
  assert.ok(Number.isInteger(repetitions) && repetitions >= 1 && repetitions <= 20);
  for (let repetition = 1; repetition <= repetitions; repetition += 1) {
    test(
      "ha explain and Task help overlay share one typed read, renderer, cut, and zero-write result" +
        (repetitions === 1 ? "" : ` (${repetition}/${repetitions})`),
      { timeout: 300_000 },
      async () => {
        const parent = mkdtempSync(path.join(tmpdir(), "ha-explain-help-overlay-")),
          root = path.join(parent, "repo"),
          userRoot = path.join(parent, "user");
        try {
          initialize(root);
          realm.bind(userRoot);
          signInAt(userRoot, "owner");
          const seeded = await seedTasks(root);
          await startDaemon(root, userRoot);
          assert.equal(
            (
              await runJson(root, userRoot, [
                "daemon",
                "repo",
                "register",
                "--repo-id",
                repoId,
                "--root",
                root,
                "--no-link",
              ])
            ).status,
            0,
          );

          // Task creation returns at durable acceptance. Wait for its followers before taking the
          // zero-write baseline, rather than sampling Git on a wall-clock budget.
          const published = await runJson(root, userRoot, [
            "receipt",
            "show",
            String(seeded.opId),
            "--wait",
            "git_verified,worktree_visible",
            "--timeout-ms",
            "5000",
          ]);
          assert.equal(published.status, 0, published.stderr);
          assert.deepEqual(
            published.value.wait,
            { state: "satisfied", unsatisfied: [] },
            JSON.stringify(published.value),
          );
          const store = makeTaskEventReader({ repoId: workspaceId(repoId), rootDir: canonicalRoot(root) }),
            beforeStream = store.read(),
            beforeGit = git(root, "status", "--porcelain=v1"),
            catalog = requireSuccess(await runJson(root, userRoot, ["explain", "task"])),
            explained = requireSuccess(await runJson(root, userRoot, ["explain", "task/task-planned"])),
            overlaid = requireSuccess(
              await runJson(root, userRoot, ["task", "--help", "--explain", "task/task-planned"]),
            );
          assert.equal(catalog.mode, "catalog");
          assert.equal(catalog.evaluatedAtCut, null);
          assert.equal(
            catalog.subjects[0]!.actions.every(
              (row) => row.available === null && row.criteria.every(({ status }) => status === "not-evaluated"),
            ),
            true,
          );
          assert.deepEqual(overlaid, explained);

          const explainHuman = await runText(root, userRoot, ["explain", "task/task-planned"]),
            overlayHuman = await runText(root, userRoot, ["task", "--help", "--explain", "task/task-planned"]);
          assert.equal(explainHuman.status, 0, explainHuman.stderr);
          assert.equal(overlayHuman.status, 0, overlayHuman.stderr);
          assert.equal(overlayHuman.stdout, explainHuman.stdout);
          assert.match(explainHuman.stdout, /evaluated cut: canonical:/u);

          const active = requireSuccess(await runJson(root, userRoot, ["explain", "task/task-active"]));
          assert.notDeepEqual(availability(explained), availability(active));

          const refs = Array.from({ length: 500 }, (_, index) =>
              index % 2 === 0 ? "task/task-planned" : "task/task-active",
            ),
            batch = requireSuccess(await runJson(root, userRoot, ["explain", ...refs]));
          console.log(
            `500 refs action bytes: ${JSON.stringify(
              Object.fromEntries(
                batch.subjects[0]!.actions.map((row) => [row.action.id, Buffer.byteLength(JSON.stringify(row))]),
              ),
            )}`,
          );
          assert.equal(batch.subjects.length, 500);
          assert.deepEqual(
            batch.subjects.map(({ ref }) => ref),
            refs,
          );
          assert.equal(
            new Set(batch.subjects.flatMap(({ actions }) => actions.map(({ evaluatedAtCut }) => evaluatedAtCut))).size,
            1,
          );
          assert.equal(batch.evaluatedAtCut, explained.evaluatedAtCut);

          const failures = await runJson(root, userRoot, [
            "explain",
            "not-a-ref",
            "fact/F-ABCDEFGH",
            "task/task-missing",
          ]);
          assert.equal(failures.status, 1, `${failures.stderr}\n${JSON.stringify(failures.value)}`);
          assert.equal(failures.value.schema, "entity-action-explanation/v1");
          assert.deepEqual(
            (failures.value as unknown as Explanation).subjects.map(({ failure }) => failure?.code),
            ["invalid_entity_ref", "unsupported_explain_target", "entity_not_found"],
          );
          const failureHuman = await runText(root, userRoot, ["explain", "not-a-ref"]);
          assert.equal(failureHuman.status, 1, failureHuman.stderr);
          assert.match(failureHuman.stdout, /^not-a-ref: invalid_entity_ref$/mu);
          assert.match(failureHuman.stdout, /^ {2}message: Entity ref not-a-ref is invalid\.$/mu);
          assert.match(
            failureHuman.stdout,
            /^ {2}next: Use a registered EntityRef such as task\/<task-id>, person\/<person-id>, or squad\/<squad-id>\.$/mu,
          );
          const overMaximum = await runJson(root, userRoot, ["explain", ...refs, "task/task-over-maximum"]);
          assert.equal(overMaximum.status, 2);
          assert.equal(overMaximum.value.code, "invalid_field");
          const retired = await runJson(root, userRoot, ["entity", "explain", "task"]);
          assert.equal(retired.status, 2);
          assert.equal(retired.value.code, "unsupported_command");

          assert.deepEqual(store.read(), beforeStream);
          // The background WAL flush may commit already-dirty ledger paths between the two samples, so
          // the reads are held to adding no dirty path rather than to an identical status.
          const dirtyPaths = (status: string) => status.split("\n").flatMap((line) => (line ? [line.slice(3)] : [])),
            dirtyBefore = new Set(dirtyPaths(beforeGit));
          assert.deepEqual(
            dirtyPaths(git(root, "status", "--porcelain=v1")).filter((dirty) => !dirtyBefore.has(dirty)),
            [],
          );
        } finally {
          await stopDaemon(root, userRoot);
          removeTempRepository(parent);
        }
      },
    );
  }

  test("ha explain reports submit availability for the same actor that can submit", { timeout: 300_000 }, async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-explain-submit-actor-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      taskId = "task-submit-actor",
      actorId = "agent:submit-actor";
    try {
      initialize(root);
      realm.bind(userRoot);
      signInAt(userRoot, "owner");
      // Prepare the caller-owned Git cut before any asynchronous ledger follower exists.
      writeFileSync(path.join(root, "README.md"), "# Explain fixture\n\nSubmit actor delivery.\n", "utf8");
      git(root, "add", "README.md");
      git(root, "commit", "--quiet", "-m", "test: prepare submit actor delivery");
      const deliveryCommit = git(root, "rev-parse", "HEAD");
      await seedTasks(root);
      await startDaemon(root, userRoot);
      assert.equal(
        (
          await runJson(root, userRoot, [
            "daemon",
            "repo",
            "register",
            "--repo-id",
            repoId,
            "--root",
            root,
            "--no-link",
          ])
        ).status,
        0,
      );
      const created = await runJson(
        root,
        userRoot,
        ["task", "create", "--title", "Submit actor", "--id", taskId, "--admin"],
        actorId,
      );
      assert.equal(created.status, 0, created.stderr);
      const packagePath = String(created.value.workspacePackagePath);
      await realizeTaskPlanFixture(root, packagePath, async () => {
        const synced = await runJson(root, userRoot, ["doc", "sync", "--submit", "--task", taskId], actorId);
        assert.equal(synced.status, 0, synced.stderr);
        return synced.value as never;
      });
      const started = await runJson(root, userRoot, ["task", "start", taskId], actorId);
      assert.equal(started.status, 0, started.stderr);
      const closeoutBody =
        `## Summary\n\nSubmit actor fixture at ${deliveryCommit}.\n\n## Verification\n\nCLI integration.\n\n` +
        "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nShared actor binding.\n";
      for (const closeoutRoot of [root, path.join(root, ".worktrees", taskId)]) {
        const closeoutPath = path.join(closeoutRoot, packagePath, "closeout.md");
        mkdirSync(path.dirname(closeoutPath), { recursive: true });
        writeFileSync(closeoutPath, closeoutBody);
      }
      const closeoutSynced = await runJson(root, userRoot, ["doc", "sync", "--submit", "--task", taskId], actorId);
      assert.equal(closeoutSynced.status, 0, closeoutSynced.stderr);

      const explained = requireSuccess(await runJson(root, userRoot, ["explain", `task/${taskId}`], actorId)),
        submit = explained.subjects[0]!.actions.find(({ action }) => action.id === "submit");
      const other = requireSuccess(await runJson(root, userRoot, ["explain", `task/${taskId}`], "agent:other-actor")),
        otherSubmit = other.subjects[0]!.actions.find(({ action }) => action.id === "submit");
      assert.equal(otherSubmit?.available, false, JSON.stringify(otherSubmit));
      const submitted = await runJson(root, userRoot, ["task", "submit", taskId], actorId);
      assert.equal(submitted.status, 0, `${submitted.stderr}\n${JSON.stringify(submitted.value)}`);
      assert.equal(submitted.value.outcome, "applied", JSON.stringify(submitted.value));
      assert.equal(submit?.available, true, JSON.stringify(submit));
    } finally {
      await stopDaemon(root, userRoot);
      removeTempRepository(parent);
    }
  });

  type Explanation = {
    readonly mode: string;
    readonly evaluatedAtCut: string | null;
    readonly subjects: readonly {
      readonly ref: string | null;
      readonly actions: readonly {
        readonly action: { readonly id: string };
        readonly available: boolean | null;
        readonly evaluatedAtCut: string | null;
        readonly criteria: readonly { readonly status: string }[];
      }[];
      readonly failure: { readonly code: string } | null;
    }[];
  };

  async function seedTasks(root: string): Promise<Record<string, unknown>> {
    const cell = await openRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(root),
        ownerId: "explain-help-overlay-seed",
        now: () => "2026-09-01T00:00:00.000Z",
      }),
      binding = withPolicyGroup(
        {
          actor: { principal: { personId: "owner" }, executor: null },
          source: "local" as const,
        },
        "contributor",
      );
    try {
      const planned = await cell.run(
        { kind: "task-create", taskId: "task-planned", title: "Planned explain target" },
        binding,
      );
      assert.equal(planned.outcome, "applied", JSON.stringify(planned));
      await cell.settlePendingMaterialization("explain planned fixture");
      await realizeTaskPlanFixture(root, String((planned as Record<string, unknown>).packagePath), (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      const active = await cell.run(
        { kind: "task-create", taskId: "task-active", title: "Active explain target" },
        binding,
      );
      assert.equal(active.outcome, "applied", JSON.stringify(active));
      await cell.settlePendingMaterialization("explain active fixture");
      await realizeTaskPlanFixture(root, String((active as Record<string, unknown>).packagePath), (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      const started = await cell.run({ kind: "task-start", taskId: "task-active" }, binding);
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await cell.read("repo.tasks.list");
      return started as Record<string, unknown>;
    } finally {
      await cell.close();
    }
  }

  function initialize(root: string): void {
    cloneGoldenGitRepo(root, { variant: "basic" });
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(path.join(root, "README.md"), "# Explain fixture\n", "utf8");
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
      "utf8",
    );
    git(root, "add", "README.md", "harness");
    git(root, "commit", "--quiet", "-m", "fixture");
  }

  async function stopDaemon(root: string, userRoot: string): Promise<void> {
    if (!existsSync(userRoot)) return;
    const pid = readDaemonPid(userRoot, repoId);
    if (pid === null) return;
    const stopped = await runText(root, userRoot, ["daemon", "stop", "--daemon-id", repoId]);
    await waitForDaemonProcessExit(pid, undefined, () => daemonStopEvidence(pid, userRoot, repoId, stopped));
  }

  async function startDaemon(root: string, userRoot: string): Promise<void> {
    const started = await runJson(root, userRoot, ["daemon", "start", "--service"]);
    if (started.status === 0) return;
    assert.equal(started.value.code, "daemon_starting", JSON.stringify(started));
    // Unbounded: the test timeout is the hang guard; daemon status is the durable predicate.
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if ((await runJson(root, userRoot, ["daemon", "status"])).status === 0) return;
    }
  }

  async function runJson(
    root: string,
    userRoot: string,
    args: readonly string[],
    actor?: string,
  ): Promise<{ readonly status: number | null; readonly value: Record<string, unknown>; readonly stderr: string }> {
    const result = await runText(root, userRoot, args, true, actor);
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {
      assert.fail(`Expected JSON output.\nstdout=${result.stdout}\nstderr=${result.stderr}`);
    }
    return { status: result.status, value, stderr: result.stderr };
  }

  async function runText(
    root: string,
    userRoot: string,
    args: readonly string[],
    json = false,
    actor?: string,
  ): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
    const started = performance.now();
    const result = await runCliInProcessWithOptions({
      argv: ["--root", root, ...(json ? ["--json"] : []), ...args],
      env: { ...environment(root, userRoot), ...(actor ? { HARNESS_ACTOR: actor } : {}) },
      replaceEnv: true,
    });
    if (args[0] === "explain" && args.length === 501)
      console.log(
        `500 refs explain stdout bytes: ${Buffer.byteLength(result.stdout)}; durationMs: ${performance.now() - started}`,
      );
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  }

  function requireSuccess(result: Awaited<ReturnType<typeof runJson>>): Explanation {
    assert.equal(result.status, 0, `${result.stderr}\n${JSON.stringify(result.value)}`);
    assert.equal(result.value.schema, "entity-action-explanation/v1");
    return result.value as unknown as Explanation;
  }

  function availability(value: Explanation): Readonly<Record<string, boolean | null>> {
    return Object.fromEntries(value.subjects[0]!.actions.map((row) => [row.action.id, row.available]));
  }

  function environment(root: string, userRoot: string): NodeJS.ProcessEnv {
    const {
      HARNESS_ACTOR: _actor,
      HARNESS_DAEMON_ENDPOINT: _endpoint,
      HARNESS_DAEMON_REPO_ID: _repo,
      HARNESS_DAEMON_ID: _daemonId,
      HARNESS_DAEMON_USER_ROOT: _daemonUserRoot,
      ...base
    } = process.env;
    return {
      ...base,
      HOME: path.join(root, ".home"),
      TMPDIR: "/tmp",
      GIT_CONFIG_GLOBAL: "/dev/null",
      HARNESS_DAEMON_USER_ROOT: userRoot,
      HARNESS_DAEMON_ID: repoId,
    };
  }

  function git(root: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  }
});
