// harness-test-tier: integration
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import path from "node:path";
import test, { type TestContext, describe } from "node:test";
import { realizedTaskPlan as realizedPlan } from "../../../tools/fixtures/task-plan.mjs";
import {
  cli,
  createRuntimeFixture,
  eventuallyFile,
  eventuallyMaterializationSettled,
  installIdentities,
  published,
  run,
  runMaybe,
  seedTask,
  assertTaskMissionPrompt,
  eventuallyNotification,
  eventuallyTerminal,
  readDispatchRecords,
  readPublishedDispatch,
  renderedRulingContract,
  workerWorktreeBoundary,
} from "./runtime-cli.fixtures.ts";
import { tmpdir } from "node:os";
import { eventuallyValue } from "../../daemon/test/fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "../../daemon/test/fixtures/runtime-stub.ts";
import {
  livingDeliverableProtocol,
  taskPlanSection,
  taskPrPublicationNote,
  taskQueryGuidance,
} from "@harness-anything/daemon/internal/runtime-spawn-mission";
import { safePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { runCommandThroughDaemon } from "../src/daemon/client.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { runRuntimeFacadeCommand } from "../src/cli-runtime-command.ts";
import { fleetNodeClaimFixture } from "../../daemon/test/fleet-node-claim.fixtures.ts";
import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

test("Runtime report is archived after the worker submits its execution", { timeout: 300_000 }, async (context) => {
  const fixture = await createRuntimeFixture(context);
  await installIdentities(fixture.parent, fixture.root, fixture.env);
  const { root, env } = fixture;
  const taskId = "task-runtime-archive",
    executionId = "exec-runtime-archive";
  const submittedTaskId = `${taskId}-submitted`,
    submittedExecutionId = `${executionId}-submitted`,
    submittedTask = await run(root, env, [
      "task",
      "create",
      "--id",
      submittedTaskId,
      "--admin",
      "--title",
      "Submitted runtime archive",
      "--risk-tier",
      "low",
    ]),
    submittedPackagePath = String(submittedTask.workspacePackagePath),
    submittedPlanPath = `${submittedPackagePath}/task_plan.md`;
  await published(root, env, submittedTask);
  writeFileSync(path.join(root, submittedPlanPath), realizedPlan("Submitted runtime archive"));
  await run(root, env, ["doc", "sync", "--submit", "--path", submittedPlanPath]);
  const started = await run(root, env, ["task", "start", submittedTaskId, "--execution-id", submittedExecutionId]);
  // The delivery commits below write repo Git directly, so the daemon must finish publishing the
  // cuts of the writes above first; otherwise the two HEAD writers race and git dies with
  // `cannot lock ref 'HEAD'`.
  await published(root, env, started);
  // This standard task submits a public code cut bound to the runtime cwd.
  const deliveryGit = (args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  deliveryGit(["init", "-b", "main"]);
  deliveryGit(["config", "user.name", "Harness Test"]);
  deliveryGit(["config", "user.email", "harness@example.test"]);
  writeFileSync(path.join(root, "README.md"), "Runtime archive baseline.\n");
  deliveryGit(["add", "README.md"]);
  deliveryGit(["commit", "-m", "test: seed runtime delivery baseline"]);
  deliveryGit(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  writeFileSync(path.join(root, "README.md"), "Runtime archive delivery.\n");
  deliveryGit(["add", "README.md"]);
  deliveryGit(["commit", "-m", "test: record runtime delivery"]);
  const submittedCut = { commitSha: deliveryGit(["rev-parse", "HEAD"]) };
  const submittedRuntime = await run(root, env, [
      "agent",
      "run",
      "terra",
      "--prompt",
      `submit-before-exit:${submittedTaskId}:${submittedCut.commitSha}`,
      "--task",
      submittedTaskId,
      "--no-stream",
    ]),
    submittedDispatchId = String((submittedRuntime.spawn as Record<string, unknown>).dispatchId),
    submittedReportPath = `${submittedPackagePath}/artifacts/reports/${submittedDispatchId}.md`;
  // The report is archived by a doc-sync publication after the runtime settles, and the dispatch
  // read derives reportPath from the archived file, so the row is read only after the file exists.
  await eventuallyFile(path.join(root, submittedReportPath));
  assert.equal(existsSync(path.join(root, submittedReportPath)), true);
  const submittedDispatch = (
    (await run(root, env, ["task", "dispatches", submittedTaskId])).dispatches as Array<Record<string, unknown>>
  ).find((row) => row.dispatchId === submittedDispatchId);
  assert.equal(submittedDispatch?.reportPath, submittedReportPath);
});

test("CLI runtime prompts and provider outcomes share a daemon", { timeout: 300_000 }, async (context) => {
  const { parent, root, env, version } = await createRuntimeFixture(context);

  // Discovery checks the complete session inventory before the failure cases add sessions.
  await context.test(
    "CLI discovers instances, runs direct prompts, resumes and streams with status retrieval",
    { timeout: 300_000 },
    async () => {
      const { artifactRoot } = await seedTask(root, env, "direct");
      const inventory = await run(root, env, ["runtime", "instance", "list"]),
        installation = (inventory.installations as Array<Record<string, unknown>>).find(
          (row) => row.kindId === "codex" && row.version === `codex ${version}`,
        );
      assert.ok(installation, JSON.stringify(inventory));
      const missingInstance = await runMaybe(root, env, [
        "runtime",
        "run",
        "missing-instance",
        "--prompt",
        "must reject",
        "--detach",
      ]);
      assert.equal(missingInstance.status, 1);
      assert.equal(missingInstance.receipt.code, "runtime_instance_not_found");
      assert.equal(missingInstance.receipt.dispatchId, undefined);
      const directPrompt = await run(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "file prompt",
        "--no-stream",
      ]);
      assert.equal((directPrompt.result as Record<string, unknown>).text, "final:file prompt");
      for (const directory of ["missions", "dispatches", "reports"])
        assert.equal(
          existsSync(path.join(artifactRoot, directory)),
          false,
          `${directory} must not exist without --task`,
        );
      const resumed = await run(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "second turn",
        "--resume",
        "provider-cli-session",
        "--no-stream",
      ]);
      assert.equal((resumed.result as Record<string, unknown>).text, "resumed:provider-cli-session:second turn");
      assert.equal((resumed.session as Record<string, unknown>).providerSessionId, "provider-cli-session");
      const streamed = spawnSync(
        process.execPath,
        [cli, "--root", root, "runtime", "run", "cli-worker", "--prompt", "stream prompt"],
        { encoding: "utf8", env },
      );
      assert.equal(streamed.status, 0, streamed.stderr);
      assert.equal(streamed.stdout.trim(), "final:stream prompt");
      const listed = await run(root, env, ["runtime", "status", "--limit", "10"]),
        sessions = listed.sessions as Array<Record<string, unknown>>;
      assert.equal(sessions.length, 3);
      assert.match(streamed.stderr, /\[message\] live:stream prompt/u, JSON.stringify(sessions));
      const detail = await run(root, env, ["runtime", "status", String(resumed.runtimeSessionId)]);
      assert.equal((detail.result as Record<string, unknown>).text, "resumed:provider-cli-session:second turn");
      const waited = await run(root, env, [
        "runtime",
        "status",
        String(resumed.runtimeSessionId),
        "--wait",
        "--no-stream",
      ]);
      assert.equal(waited.command, "runtime-status");
      assert.equal(waited.summary, "resumed:provider-cli-session:second turn");
    },
  );

  await context.test(
    "Provider failures preserve reasons, redact secrets and publish failed task archives",
    { timeout: 300_000 },
    async (context) => {
      await installIdentities(parent, root, env);
      const { taskId, executionId, packagePath, artifactRoot } = await seedTask(root, env, "failure");
      // This file's subject is the terminal record a provider failure leaves behind: its reason,
      // redaction, archive and resume hint. The retry ladder is provider-fallback.integration.test.ts's
      // subject, so pin it to zero rounds here and keep each failure one attempt. Repository settings
      // are principal-owned, so this write runs as the fixture's person, not its runtime executor.
      await run(root, { ...env, HARNESS_ACTOR: "" }, ["settings", "update", "--runtime-provider-max-retries", "0"]);
      await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const emptyFailure = await runMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "failure:empty",
        "--no-stream",
      ]);
      assert.equal(emptyFailure.status, 1);
      assert.equal(emptyFailure.receipt.code, "provider_exit");
      assert.match(String(emptyFailure.receipt.reason), /^Provider exited with code 1 and produced no output\./u);
      assert.match(String(emptyFailure.receipt.summary), /^Provider exited with code 1 and produced no output\./u);
      const secret = "sk-runtime-secret-1234567890",
        secretFailure = await runMaybe(root, env, [
          "runtime",
          "run",
          "cli-worker",
          "--prompt",
          "failure:secret",
          "--no-stream",
        ]);
      assert.equal(secretFailure.status, 1);
      assert.match(String(secretFailure.receipt.reason), /Provider exited with code 1.*OPENAI_API_KEY=\[REDACTED\]/u);
      assert.doesNotMatch(JSON.stringify(secretFailure.receipt), new RegExp(secret, "u"));
      assert.doesNotMatch(
        readFileSync(path.join(root, ".harness", "requests", "requests.jsonl"), "utf8"),
        new RegExp(secret, "u"),
      );
      const structuredFailure = await runMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "failure:structured",
        "--no-stream",
      ]);
      assert.equal(structuredFailure.status, 1);
      assert.match(String(structuredFailure.receipt.reason), /structured provider failure/u);
      assert.doesNotMatch(JSON.stringify(structuredFailure.receipt), new RegExp(secret, "u"));
      const quotaFailure = await runMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "failure:429",
        "--no-stream",
      ]);
      assert.equal(quotaFailure.status, 1);
      assert.equal(quotaFailure.receipt.code, "quota_exhausted");
      assert.match(
        String(quotaFailure.receipt.reason),
        /faultClass=quota_exhausted; resetAt=2026-09-06T05:06:07\.000Z;.*credit balance exhausted/u,
      );
      const quotaAttempt = (
        (quotaFailure.receipt.session as Record<string, unknown>).attemptChain as {
          attempts: Array<Record<string, unknown>>;
        }
      ).attempts[0]!;
      assert.equal(quotaAttempt.classification, "provider_quota");
      assert.equal(quotaAttempt.resetAt, "2026-09-06T05:06:07.000Z");
      assert.match(String(quotaAttempt.nextAction), /ha runtime run --resume-dispatch/u);
      writeFileSync(
        path.join(root, "failure-batch.json"),
        JSON.stringify({
          schema: "runtime-batch/v1",
          maxConcurrency: 1,
          dispatches: [{ instance: "cli-worker", prompt: "failure:empty" }],
        }),
      );
      const failureBatch = await runMaybe(root, env, ["runtime", "batch", "failure-batch.json"]);
      assert.equal(failureBatch.status, 1);
      const failureRow = (failureBatch.receipt.dispatches as Array<Record<string, unknown>>)[0]!;
      assert.equal(failureRow.code, "provider_exit");
      assert.match(String(failureRow.reason), /^Provider exited with code 1 and produced no output\./u);
      await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const detachedFailure = await run(root, env, [
        "agent",
        "run",
        "terra",
        "--prompt",
        "failure:429",
        "--cwd",
        ".",
        "--task",
        taskId,
        "--detach",
      ]);
      const failureWait = await runMaybe(root, env, ["runtime", "status", "--task", taskId, "--wait", "--no-stream"]);
      assert.equal(detachedFailure.outcome, "running");
      assert.equal(failureWait.status, 1, `${failureWait.stderr}\n${JSON.stringify(failureWait.receipt)}`);
      assert.equal(failureWait.receipt.outcome, "failed");
      const failedRow = (failureWait.receipt.dispatches as Array<Record<string, unknown>>).find(
        (row) => row.dispatchId === detachedFailure.dispatchId,
      );
      assert.equal(failedRow?.status, "failed");
      assert.equal(failedRow?.classification, "provider_quota");
      assert.equal(failedRow?.resetAt, "2026-09-06T05:06:07.000Z");
      assert.equal(failedRow?.nextAction, `ha agent run terra --resume-dispatch ${String(detachedFailure.dispatchId)}`);
      assert.equal(failedRow?.exitCode, 1);
      assert.equal(failedRow?.dispatchPath, `${packagePath}/artifacts/dispatches/${detachedFailure.dispatchId}.json`);
      await eventuallyFile(path.join(artifactRoot, "reports", `${detachedFailure.dispatchId}.md`));
      const publishedFailureRow = (
        (await runMaybe(root, env, ["task", "dispatches", taskId])).receipt.dispatches as Array<Record<string, unknown>>
      ).find((row) => row.dispatchId === detachedFailure.dispatchId);
      assert.equal(
        publishedFailureRow?.reportPath,
        `${packagePath}/artifacts/reports/${detachedFailure.dispatchId}.md`,
      );
      const healthAfterRuntimeFailure = await eventuallyMaterializationSettled(root, env);
      assert.equal(healthAfterRuntimeFailure.state, "ok", JSON.stringify(healthAfterRuntimeFailure));
      context.diagnostic(
        `detach -> task wait failure: ${JSON.stringify({
          detached: detachedFailure,
          wait: failureWait.receipt,
          dispatch: failedRow,
          materialization: healthAfterRuntimeFailure,
        })}`,
      );
    },
  );

  await context.test(
    "Task dispatch rejects an incomplete plan then automatically acquires its lease",
    { timeout: 300_000 },
    async (context) => {
      const taskId = "task-runtime-automatic-lease";
      const automaticTaskId = `${taskId}-automatic`;
      const automaticTask = await run(root, env, [
        "task",
        "create",
        "--id",
        automaticTaskId,
        "--admin",
        "--title",
        "Automatic lease",
      ]);
      const automaticPackagePath = String(automaticTask.workspacePackagePath),
        automaticPlanPath = `${automaticPackagePath}/task_plan.md`,
        oneSectionMissing = realizedPlan("Automatic lease").replace(/\n\n## Constraints\n\n[^\n]+/u, "");
      await published(root, env, automaticTask);
      writeFileSync(path.join(root, automaticPlanPath), oneSectionMissing);
      const automaticArgs = [
          "agent",
          "run",
          "terra",
          "--prompt",
          "must acquire its lease",
          "--cwd",
          ".",
          "--task",
          automaticTaskId,
          "--detach",
        ],
        placeholderLease = await runMaybe(root, env, automaticArgs);
      assert.equal(placeholderLease.status, 1);
      assert.equal(placeholderLease.receipt.code, "plan_placeholder");
      assert.deepEqual(placeholderLease.receipt.diagnostic, {
        kind: "missing-sections",
        documentPath: automaticPlanPath,
        diskDiffers: true,
        missingSections: [{ section: "Constraints", reason: "empty" }],
      });
      writeFileSync(path.join(root, automaticPackagePath, "task_plan.md"), realizedPlan("Automatic lease"));
      const automaticPlanSync = await run(root, env, ["doc", "sync", "--submit", "--path", automaticPlanPath]);
      const automaticLease = await runMaybe(root, env, automaticArgs);
      assert.equal(automaticLease.status, 0, JSON.stringify(automaticLease));
      assert.equal(automaticLease.receipt.outcome, "running");
      assert.equal(typeof automaticLease.receipt.dispatchId, "string");
      context.diagnostic(
        `revision-aware plan hint: ${JSON.stringify({
          before: {
            outcome: placeholderLease.receipt.outcome,
            code: placeholderLease.receipt.code,
            diagnostic: placeholderLease.receipt.diagnostic,
          },
          sync: { outcome: automaticPlanSync.outcome, summary: automaticPlanSync.summary },
          after: {
            outcome: automaticLease.receipt.outcome,
            dispatchId: automaticLease.receipt.dispatchId,
          },
        })}`,
      );
      // This case owns the detached session and settles it before its daemon is torn down. The stub
      // worker delivers nothing on the task, so the settled outcome is unknown and the wait exits 1.
      await runMaybe(root, env, [
        "runtime",
        "status",
        String(automaticLease.receipt.runtimeSessionId),
        "--wait",
        "--no-stream",
      ]);
    },
  );
});

describe("runtime-cli-dispatch-cancellation", () => {
  test("dispatch JSONL reads ignore only an unterminated tail record", (context) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-dispatch-tail-")),
      dispatchId = "dispatch-tail",
      stream = path.join(root, ".harness", "runtime", "dispatches", `${dispatchId}.jsonl`),
      record = JSON.stringify({ kind: "provider_event", event: { type: "thread.started" } });
    context.after(() => removeTempRepository(root));
    mkdirSync(path.dirname(stream), { recursive: true });

    writeFileSync(stream, record.slice(0, -1));
    assert.deepEqual(readDispatchRecords(root, dispatchId), []);
    writeFileSync(stream, `${record}\n${record.slice(0, -1)}`);
    assert.deepEqual(readDispatchRecords(root, dispatchId), [JSON.parse(record)]);
    writeFileSync(stream, `${record}\n{"kind":}\n`);
    assert.throws(() => readDispatchRecords(root, dispatchId), SyntaxError);
  });

  test(
    "parked runtime awaits omit the repo-read response deadline at the transport seam",
    { timeout: 300_000 },
    async (context) => {
      const { root, env } = await createRuntimeFixture(context);
      const deadlines: unknown[] = [];
      const captureDeadline =
        <Args extends unknown[], Result>(_request: (...args: Args) => Promise<Result>) =>
        async (...args: Args): Promise<Result> => {
          deadlines.push(args[4]);
          return { ok: true } as Result;
        };
      await runCommandThroughDaemon(
        {
          rootDir: safePath(root),
          repoId: "runtime-cli",
          json: true,
          method: "repo.agentRuntime.sessions.await",
          action: { kind: "runtime-sessions-await", runtimeSessionIds: ["runtime-1"], noStream: true },
        },
        undefined,
        { env },
        captureDeadline,
      );
      await runCommandThroughDaemon(
        {
          rootDir: safePath(root),
          repoId: "runtime-cli",
          json: true,
          method: "repo.agentRuntime.overview",
          action: { kind: "runtime-status", taskId: "task-1" },
        },
        undefined,
        { env },
        captureDeadline,
      );
      assert.deepEqual(deadlines, [undefined, 30_000]);
    },
  );

  const cancellationResumeTest = async (context: TestContext) => {
    const fixture = await createRuntimeFixture(context);
    await installIdentities(fixture.parent, fixture.root, fixture.env);
    const { parent, root, env, userRoot, daemonId } = fixture;
    const { taskId, executionId, packagePath, artifactRoot } = await seedTask(root, env, "cancel-resume");
    const workerRelative = ".worktrees/resume-worker",
      workerRoot = path.join(root, workerRelative);
    mkdirSync(workerRoot, { recursive: true });
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const notificationOnce = path.join(workerRoot, ".notify-once");
    const onceNotifier = writeProviderExecutable(
      path.join(parent, "notify-once"),
      'const fs = require("node:fs"); fs.readFileSync(0, "utf8"); fs.appendFileSync(".notify-once", "once\\n");\n',
    );
    const detached = await run(root, env, [
        "agent",
        "run",
        "terra",
        "--prompt",
        "hold",
        "--task",
        taskId,
        "--cwd",
        workerRelative,
        "--detach",
        "--on-exit",
        onceNotifier,
      ]),
      detachedDispatchId = String(detached.dispatchId),
      detachedSessionId = String(detached.runtimeSessionId),
      running = await run(root, env, ["task", "dispatches", taskId]);
    assert.equal(detached.outcome, "running");
    assert.equal(
      (running.dispatches as Array<Record<string, unknown>>).find((row) => row.dispatchId === detachedDispatchId)
        ?.status,
      "running",
    );
    // Cancellation terminates promptly; witness the output this test expects to archive first.
    await eventuallyValue(
      () =>
        readDispatchRecords(root, detachedDispatchId).find((record) => {
          const event = record.event as { item?: { id?: string } } | undefined;
          return record.kind === "provider_event" && event?.item?.id === "live";
        }) ?? null,
      `dispatch ${detachedDispatchId} provider live event`,
    );
    assert.equal((await run(root, env, ["runtime", "cancel", detachedSessionId])).detail, "cancelled");
    assert.equal((await run(root, env, ["runtime", "cancel", detachedSessionId])).detail, "already-exited");
    const cancelled = await eventuallyTerminal(root, env, ["task", "dispatches", taskId]),
      cancelledRow = (cancelled.dispatches as Array<Record<string, unknown>>).find(
        (row) => row.dispatchId === detachedDispatchId,
      )!;
    assert.equal(cancelledRow.status, "cancelled");
    assert.equal(
      (
        JSON.parse(
          await readPublishedDispatch(path.join(artifactRoot, "dispatches", `${detachedDispatchId}.json`)),
        ) as Record<string, unknown>
      ).outcome,
      "cancelled",
    );
    const cancelledMission = await readPublishedDispatch(
      path.join(artifactRoot, "missions", `${detachedDispatchId}.md`),
    );
    assertTaskMissionPrompt(cancelledMission, {
      repoId: "runtime-cli",
      taskId,
      workerRoot: realpathSync.native(workerRoot),
      taskPackageRoot: path.join(realpathSync.native(root), packagePath),
      daemonUserRoot: userRoot,
      daemonId,
      runtimeSessionId: detachedSessionId,
      mission: `${taskPlanSection(realizedPlan("cancel-resume"))}\n\n${taskQueryGuidance(taskId)}\n\n${renderedRulingContract(detachedDispatchId)}\n\n${workerWorktreeBoundary}\n\n本任务的提交将由评审员 closeout-reviewer 审查（内置默认）。提交即自动派评审；预算未耗尽时 changes_requested 会回到本轮返工并携带评审报告，预算耗尽后由业主使用 ha task rework <task-id> --reason <why> 退回。\n\n${livingDeliverableProtocol("baseline")!}\n\n${taskPrPublicationNote}\n\nhold`,
    });
    // A cancelled run authored no dispatch report; archiving its interrupted text as one left a
    // daemon-managed fragment the worker could not retire. The dispatch record and mission still
    // settle, and the partial output stays reachable through the record's resultRef.
    assert.equal(
      existsSync(path.join(artifactRoot, "reports", `${detachedDispatchId}.md`)),
      false,
      "cancelled dispatch must not publish a fallback report",
    );
    const cancelledWait = await runMaybe(root, env, ["runtime", "status", detachedSessionId, "--wait", "--no-stream"]);
    assert.equal(cancelledWait.status, 1);
    assert.equal(cancelledWait.receipt.outcome, "cancelled");
    const cancelledNotificationTrace = await eventuallyNotification(root, detachedDispatchId);
    await eventuallyFile(notificationOnce);
    const onceLines = readFileSync(notificationOnce, "utf8").trim().split(/\r?\n/u),
      cancelledRecords = readDispatchRecords(root, detachedDispatchId).filter(
        (record) => record.kind === "exit_notification",
      );
    assert.equal(onceLines.length, 1, JSON.stringify(onceLines));
    assert.equal(cancelledRecords.filter((record) => record.phase === "started").length, 1);
    assert.equal(cancelledRecords.filter((record) => record.phase === "finished").length, 1);
    assert.equal(cancelledNotificationTrace.finished?.exitCode, 0);
    context.diagnostic(
      `notification at-most-once: ${JSON.stringify({ executions: onceLines.length, records: cancelledRecords })}`,
    );
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const originalHeader = readDispatchRecords(root, detachedDispatchId)[0]!;
    const mismatchedAgent = await runMaybe(root, env, [
      "agent",
      "run",
      "astra",
      "--resume-dispatch",
      detachedDispatchId,
      "--prompt",
      "follow up",
      "--no-stream",
    ]);
    assert.equal(mismatchedAgent.status, 1);
    assert.equal(mismatchedAgent.receipt.code, "runtime_resume_agent_mismatch");
    // The resumed worker completes its provider turn but commits nothing, so the dispatch settles
    // stopped and the no-stream wait exits 1 (F-4C182EEE).
    const resumedDispatch = await runMaybe(root, env, [
      "agent",
      "run",
      "terra",
      "--resume-dispatch",
      detachedDispatchId,
      "--prompt",
      "follow up",
      "--no-stream",
    ]);
    assert.equal(resumedDispatch.status, 1, `${resumedDispatch.stderr}\n${JSON.stringify(resumedDispatch.receipt)}`);
    const resumedDispatchId = String((resumedDispatch.receipt.spawn as Record<string, unknown>).dispatchId),
      resumedText = String((resumedDispatch.receipt.result as Record<string, unknown>).text),
      stopGuidance =
        `\n\nTask ${taskId} is not submitted: the worker exited without a submitted delivery. ` +
        `Recover the stopped worker with: ha agent run terra --task ${taskId} --recover-dispatch ${resumedDispatchId} ` +
        `--execution-id ${executionId} --expected-version <revision> --idempotency-key <key>`;
    assert.ok(resumedText.startsWith("resumed:provider-cli-session:"), resumedText);
    assert.ok(resumedText.endsWith(stopGuidance), "an unsubmitted resume must carry its continuation entry");
    assertTaskMissionPrompt(resumedText.slice("resumed:provider-cli-session:".length, -stopGuidance.length), {
      repoId: "runtime-cli",
      taskId,
      workerRoot: realpathSync.native(workerRoot),
      taskPackageRoot: path.join(realpathSync.native(root), packagePath),
      daemonUserRoot: userRoot,
      daemonId,
      runtimeSessionId: String(resumedDispatch.receipt.runtimeSessionId),
      mission: `${taskPlanSection(realizedPlan("cancel-resume"))}\n\n${taskQueryGuidance(taskId)}\n\n${renderedRulingContract(resumedDispatchId)}\n\n${workerWorktreeBoundary}\n\n本任务的提交将由评审员 closeout-reviewer 审查（内置默认）。提交即自动派评审；预算未耗尽时 changes_requested 会回到本轮返工并携带评审报告，预算耗尽后由业主使用 ha task rework <task-id> --reason <why> 退回。\n\n${livingDeliverableProtocol("baseline")!}\n\n${taskPrPublicationNote}\n\nfollow up`,
      continuationContext: true,
    });
    const resumedRow = (
      (await runMaybe(root, env, ["task", "dispatches", taskId])).receipt.dispatches as Array<Record<string, unknown>>
    ).find((row) => row.dispatchId === resumedDispatchId);
    assert.equal(resumedRow?.status, "stopped");
    const resumedHeader = readDispatchRecords(root, resumedDispatchId)[0];
    assert.equal(resumedHeader?.agentId, "terra");
    assert.equal(resumedHeader?.cwd, realpathSync.native(workerRoot));
    assert.equal(resumedHeader?.model, originalHeader.model);
    assert.equal(resumedHeader?.permissionMode, originalHeader.permissionMode);
    assert.equal(resumedHeader?.resumedFromDispatchId, detachedDispatchId);
    const duplicateResume = await runMaybe(root, env, [
      "agent",
      "run",
      "terra",
      "--resume-dispatch",
      detachedDispatchId,
      "--prompt",
      "again",
      "--no-stream",
    ]);
    assert.equal(duplicateResume.status, 1);
    assert.equal(duplicateResume.receipt.code, "runtime_dispatch_already_resumed");
    assert.equal((duplicateResume.receipt.diagnostic as Record<string, unknown>).actual, resumedDispatchId);
    assert.equal(
      (
        JSON.parse(
          await readPublishedDispatch(path.join(artifactRoot, "dispatches", `${resumedDispatchId}.json`)),
        ) as Record<string, unknown>
      ).providerSessionId,
      "provider-cli-session",
    );
  };

  test(
    "Cancellation is idempotent, notifies once and resumes the archived provider session",
    { timeout: 60_000 },
    cancellationResumeTest,
  );
});

describe("agent-claim-next", () => {
  test(
    "two node consumers race a real TLS CAS pool; loser advances then both exhaust",
    { timeout: 60_000 },
    async (t) => {
      const f = await fleetNodeClaimFixture(t);
      for (const taskId of ["task-first", "task-next"]) {
        assert.equal((await f.command("node-one", { kind: "task-create", taskId, title: taskId })).outcome, "applied");
      }
      assert.equal(
        (await f.command("node-one", { kind: "settings-update", fleetClaimScope: "startable" })).outcome,
        "applied",
      );
      const parsed = parseThinCommand(["agent", "run", "sol", "--claim-next"]);
      assert.equal(parsed.ok, true, JSON.stringify(parsed));
      if (!parsed.ok) throw new Error(parsed.nextAction);
      const bothRead = Promise.withResolvers<void>(),
        launches: { nodeId: string; taskId: string }[] = [];
      let reads = 0;
      const startResults: JsonObject[] = [];
      const consume = (nodeId: string, synchronize: boolean) =>
        runRuntimeFacadeCommand(
          parsed.command,
          () => {},
          async (command) => {
            if (command.method === "repo.tasks.claimable") {
              const pool = await f.host.read("lease-repo", "repo.tasks.claimable", {}, f.owners.auth({ nodeId }));
              if (synchronize) {
                if (++reads === 2) bothRead.resolve();
                await bothRead.promise;
              }
              return pool as unknown as JsonObject;
            }
            if (command.action.kind === "task-start") {
              const result = (await f.command(nodeId, { ...command.action })) as unknown as JsonObject;
              startResults.push(result);
              return result;
            }
            assert.equal(command.method, "repo.agentRuntime.spawn");
            const taskId = String(command.action.taskId);
            const shown = await f.host.run("lease-repo", { kind: "task-show", taskId }, f.owners.auth({ nodeId }));
            assert.equal(JSON.parse(String(shown.evidence)).lease.source.nodeId, nodeId);
            launches.push({ nodeId, taskId });
            // Provider launch is a boundary spy: lease acquisition and candidate selection above are real.
            return { ok: true, runtimeSessionId: `runtime-${nodeId}`, dispatchId: `dispatch-${nodeId}` };
          },
        );
      const results = await Promise.all([consume("node-one", true), consume("node-two", true)]);
      assert.deepEqual(
        results.map((r) => r.outcome),
        ["running", "running"],
      );
      assert.equal(startResults.filter((r) => r.outcome === "applied").length, 2);
      assert.equal(startResults.filter((r) => r.code === "lease_conflict").length, 1);
      assert.equal(new Set(launches.map((l) => l.taskId)).size, 2);
      assert.equal(launches.length, 2);
      const empty = await Promise.all([consume("node-one", false), consume("node-two", false)]);
      assert.deepEqual(
        empty.map((r) => r.outcome),
        ["empty", "empty"],
      );
      assert.equal(launches.length, 2);
      console.log(
        "claim-next evidence: 2 nodes, 2 candidates, 2 applied (1 per task), 1 lease_conflict, 2 launches, 2 empty exits",
      );
    },
  );

  test(
    "real CLI socket entry reads candidates, starts through TLS, and reaches runtime spawn",
    { timeout: 120_000 },
    async (t) => {
      const { createJsonRpcProtocolServer } = await import("@harness-anything/daemon"),
        { createUnixSocketTransportServer } = await import("@harness-anything/daemon"),
        { localUserDaemonEndpoint } = await import("@harness-anything/daemon/internal/client/local-daemon-target");
      const teardown: { transport?: ReturnType<typeof createUnixSocketTransportServer> } = {};
      t.after(async () => {
        if (teardown.transport) await teardown.transport.stop();
      });
      const f = await fleetNodeClaimFixture(t);
      assert.equal(
        (await f.command("node-one", { kind: "task-create", taskId: "task-cli", title: "CLI" })).outcome,
        "applied",
      );
      assert.equal(
        (await f.command("node-one", { kind: "settings-update", fleetClaimScope: "startable" })).outcome,
        "applied",
      );
      const { makeDaemonCommandReceipt } = await import(
        "@harness-anything/daemon/internal/protocol/daemon-protocol.contract"
      );
      let launched = 0,
        startReceipt: JsonObject;
      const userRoot = path.join(f.root, "user"),
        socketPath = localUserDaemonEndpoint(userRoot, "claim-cli");
      const transport = createUnixSocketTransportServer({
        daemonId: "claim-cli",
        socketPath,
        createProtocolServer: (_auth, emit) =>
          createJsonRpcProtocolServer({
            host: {
              ...f.host,
              run: async (_repo, action) => {
                assert.equal(action.kind, "task-start");
                const result = await f.command("node-one", action);
                startReceipt = makeDaemonCommandReceipt("runtime-spawn", result.receipt!);
                return result as never;
              },
              spawnRuntime: async (_repo, payload) => {
                assert.equal(payload.taskId, "task-cli");
                assert.equal(payload.agentId, "sol");
                assert.equal(payload.claimNext, undefined);
                const shown = await f.host.run(
                  "lease-repo",
                  { kind: "task-show", taskId: "task-cli" },
                  f.owners.auth({ nodeId: "node-one" }),
                );
                assert.equal(JSON.parse(String(shown.evidence)).lease.source.nodeId, "node-one");
                launched++;
                const fields = [
                  "schema",
                  "ok",
                  "command",
                  "outcome",
                  "opId",
                  "revision",
                  "evidence",
                  "visibility",
                  "proof",
                  "cut",
                  "commitSha",
                  "status",
                  "acceptance",
                  "projection",
                  "git",
                  "worktree",
                  "replica",
                  "authorizationDecision",
                ];
                return {
                  ...Object.fromEntries(fields.map((key) => [key, startReceipt[key]])),
                  runtimeSessionId: "runtime-cli",
                  dispatchId: "dispatch-cli",
                } as JsonObject;
              },
            },
            build: { commit: null },
            authContext: f.owners.auth({ nodeId: "node-one" }),
            emit,
          }),
      });
      teardown.transport = transport;
      await transport.start();
      const invoke = async () => {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HARNESS_")));
        const result = await runCliInProcessWithOptions({
          argv: ["--root", f.repo, "--json", "agent", "run", "sol", "--claim-next"],
          env: {
            ...env,
            HARNESS_DAEMON_USER_ROOT: userRoot,
            HARNESS_DAEMON_ID: "claim-cli",
            HARNESS_DAEMON_ENDPOINT: socketPath,
            HARNESS_DAEMON_REPO_ID: "lease-repo",
          },
          replaceEnv: true,
        });
        assert.equal(result.status, 0, result.stderr + result.stdout);
        return JSON.parse(result.stdout);
      };
      assert.equal((await invoke()).outcome, "running");
      assert.equal((await invoke()).outcome, "empty");
      assert.equal(launched, 1);
    },
  );

  test(
    "Task-bound batch enforces one lease holder and archives successful dispatches",
    { timeout: 300_000 },
    async (context) => {
      const fixture = await createRuntimeFixture(context);
      const { parent, root, env } = fixture;
      await installIdentities(parent, root, env);
      const { taskId, executionId, packagePath, artifactRoot } = await seedTask(root, env, "batch");
      await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      mkdirSync(path.join(artifactRoot, "missions"), { recursive: true });
      writeFileSync(path.join(artifactRoot, "missions", "existing-mission.md"), "existing mission");
      await run(root, env, [
        "doc",
        "sync",
        "--submit",
        "--path",
        `${packagePath}/artifacts/missions/existing-mission.md`,
      ]);
      const tracker = path.join(root, ".batch-tracker");
      writeFileSync(
        path.join(root, "batch.json"),
        JSON.stringify(
          {
            schema: "runtime-batch/v1",
            maxConcurrency: 2,
            dispatches: [
              { instance: "cli-worker", agent: "fable", to: "missing-agent", prompt: "must reject" },
              {
                instance: "cli-worker",
                agent: "fable",
                to: "terra",
                model: "runtime-test-model",
                effort: "high",
                fast: true,
                prompt: "batch hold one",
                task: taskId,
              },
              {
                instance: "cli-worker",
                agent: "fable",
                to: "terra",
                effort: "high",
                fast: true,
                prompt: "batch hold two",
                cwd: ".",
                task: taskId,
              },
              {
                instance: "cli-worker",
                agent: "fable",
                to: "terra",
                effort: "high",
                fast: true,
                mission: "existing-mission",
                task: taskId,
              },
              {
                instance: "cli-worker",
                agent: "fable",
                to: "terra",
                effort: "high",
                fast: true,
                prompt: "batch hold three",
                task: taskId,
              },
            ],
          },
          null,
          2,
        ),
      );
      const batch = await runMaybe(root, env, ["runtime", "batch", "batch.json"]);
      assert.equal(batch.status, 1, `${batch.stderr}\n${JSON.stringify(batch.receipt)}`);
      assert.equal(batch.receipt.command, "runtime-batch");
      // The no-delivery task workers settle stopped, so the batch aggregate reports partial_failure
      // alongside its rejected dispatch instead of restated successes.
      assert.equal(batch.receipt.outcome, "partial_failure");
      const batchRows = batch.receipt.dispatches as Array<Record<string, unknown>>;
      assert.equal(batchRows.length, 5);
      const taskBatchRows = batchRows.slice(1),
        // The dispatched task workers settle stopped (no delivery); the ones that lost the single
        // lease race stay rejected. Both together must cover every task-bound row.
        settledTaskBatchRows = taskBatchRows.filter((row) => row.status === "stopped"),
        rejectedTaskBatchRows = taskBatchRows.filter((row) => row.status === "rejected");
      assert.ok(settledTaskBatchRows.length >= 1, JSON.stringify(batch.receipt));
      assert.equal(
        settledTaskBatchRows.length + rejectedTaskBatchRows.length,
        taskBatchRows.length,
        JSON.stringify(batch.receipt),
      );
      // A row that races a live writer or lease holder is refused; after the holder stopped it must
      // name the stopped dispatch instead of silently dispatching a second worker (#4376).
      assert.equal(
        rejectedTaskBatchRows.every((row) =>
          ["runtime_task_writer_conflict", "runtime_task_lease_required", "dispatch_recovery_fence_required"].includes(
            String(row.code),
          ),
        ),
        true,
        JSON.stringify(batch.receipt),
      );
      for (const row of rejectedTaskBatchRows.filter((entry) => entry.code === "runtime_task_writer_conflict"))
        assert.ok(
          settledTaskBatchRows.some((holder) =>
            String(row.reason).includes(`runtimeSessionId=${holder.runtimeSessionId}`),
          ),
          JSON.stringify(row),
        );
      assert.equal(batchRows[0]?.code, "squad_member_not_found");
      assert.equal(
        settledTaskBatchRows.every(
          (row) => typeof row.dispatchId === "string" && typeof row.runtimeSessionId === "string",
        ),
        true,
      );
      const batchDispatchIds = new Set(settledTaskBatchRows.map((row) => String(row.dispatchId))),
        batchDispatches = (
          (await runMaybe(root, env, ["task", "dispatches", taskId])).receipt.dispatches as Array<
            Record<string, unknown>
          >
        ).filter((row) => batchDispatchIds.has(String(row.dispatchId)));
      assert.equal(batchDispatches.length, settledTaskBatchRows.length);
      assert.equal(
        batchDispatches.every(
          (row) => row.agentId === "terra" && row.delegatedByAgentId === "fable" && row.squadId === "core-squad",
        ),
        true,
        JSON.stringify(batchDispatches),
      );
      const batchArchives = settledTaskBatchRows.map((row) =>
        path.join(artifactRoot, "dispatches", `${String(row.dispatchId)}.json`),
      );
      await Promise.all(batchArchives.map(eventuallyFile));
      assert.deepEqual(
        batchArchives.filter((archive) => !existsSync(archive)),
        [],
        "successful runtime batch dispatch archives must become visible",
      );
      const slowBatchArchive = batchArchives[0]!;
      assert.equal(
        (JSON.parse(readFileSync(slowBatchArchive, "utf8")) as Record<string, unknown>).reasoningEffort,
        "high",
      );
      assert.equal((JSON.parse(readFileSync(slowBatchArchive, "utf8")) as Record<string, unknown>).fast, true);
      const events = existsSync(tracker) ? readFileSync(tracker, "utf8").trim().split("\n").filter(Boolean) : [],
        trackedBatchDispatches = settledTaskBatchRows.filter((row) => row.index !== 3).length;
      let active = 0,
        peak = 0;
      for (const event of events) {
        active += event === "start" ? 1 : -1;
        peak = Math.max(peak, active);
      }
      assert.equal(events.filter((event) => event === "start").length, trackedBatchDispatches);
      assert.equal(events.filter((event) => event === "end").length, trackedBatchDispatches);
      assert.ok(peak <= 1, `task-bound batch exceeded its single lease holder: ${events.join(",")}`);
    },
  );
});
