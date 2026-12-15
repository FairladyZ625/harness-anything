// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { realizedTaskPlan as realizedPlan } from "../../../tools/fixtures/task-plan.mjs";
import {
  assertTaskMissionPrompt,
  createRuntimeFixture,
  eventuallyFile,
  eventuallyNotification,
  eventuallyTerminal,
  installIdentities,
  readDispatchRecords,
  readPublishedDispatch,
  renderedRulingContract,
  run,
  runMaybe,
  seedTask,
  workerWorktreeBoundary,
} from "./runtime-cli.fixtures.ts";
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
    (running.dispatches as Array<Record<string, unknown>>).find((row) => row.dispatchId === detachedDispatchId)?.status,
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
  const cancelledMission = await readPublishedDispatch(path.join(artifactRoot, "missions", `${detachedDispatchId}.md`));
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
