// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  createRuntimeFixture,
  eventuallyRuntimeReaderReuse,
  eventuallyTerminal,
  installIdentities,
  readDispatchRecords,
  run,
  runMaybe,
  runSpawnMaybe,
  seedTask,
} from "./runtime-cli.fixtures.ts";
import { eventuallyValue } from "../../daemon/test/fixtures/runtime-ingress.ts";

test(
  "rejected task resume stream cleanup follows the observed lease stop proof",
  { timeout: 300_000 },
  async (context) => {
    const fixture = await createRuntimeFixture(context);
    await installIdentities(fixture.parent, fixture.root, fixture.env);
    const { root, env } = fixture,
      { taskId, executionId } = await seedTask(root, env, "rejected-resume-stop-proof");
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const detached = await run(root, env, [
      "agent",
      "run",
      "terra",
      "--prompt",
      "hold",
      "--cwd",
      ".",
      "--task",
      taskId,
      "--detach",
    ]);
    const sourceDispatchId = String(detached.dispatchId),
      sourceSessionId = String(detached.runtimeSessionId);
    await eventuallyValue(
      () =>
        readDispatchRecords(root, sourceDispatchId).find((record) => {
          const event = record.event as { item?: { id?: string } } | undefined;
          return record.kind === "provider_event" && event?.item?.id === "live";
        }) ?? null,
      `dispatch ${sourceDispatchId} provider live event`,
    );
    assert.equal((await run(root, env, ["runtime", "cancel", sourceSessionId])).detail, "cancelled");
    await eventuallyTerminal(root, env, ["task", "dispatches", taskId]);
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);

    const streamRoot = path.join(root, ".harness", "runtime", "dispatches"),
      streamsBeforeRejectedResume = readdirSync(streamRoot).sort(),
      leaseBeforeRejectedResume = (
        JSON.parse(String((await run(root, env, ["task", "show", taskId])).evidence)) as {
          lease: { phase: string } | null;
        }
      ).lease?.phase;
    assert.equal(leaseBeforeRejectedResume, "held", "the task must hold its lease before retry admission");
    const rejectedResume = await runMaybe(root, env, [
      "runtime",
      "run",
      "--resume-dispatch",
      sourceDispatchId,
      "--prompt",
      "failure:empty",
      "--detach",
    ]);
    assert.equal(rejectedResume.status, 1);
    assert.equal(rejectedResume.receipt.code, "runtime_resume_failed", JSON.stringify(rejectedResume.receipt));

    const streamsAfterRejectedResume = readdirSync(streamRoot).sort(),
      leasePhase =
        (
          JSON.parse(String((await run(root, env, ["task", "show", taskId])).evidence)) as {
            lease: { phase: string } | null;
          }
        ).lease?.phase ?? null,
      addedStreams = streamsAfterRejectedResume.filter((stream) => !streamsBeforeRejectedResume.includes(stream));
    context.diagnostic(`rejected resume settlement: ${JSON.stringify({ leasePhase, addedStreams })}`);
    // The persisted lease is the settlement's stop-proof result; unresolved proof leaves it held,
    // while a proven stop releases it. The stream assertion follows that observed state.
    if (leasePhase === "held") {
      assert.equal(addedStreams.length, 1, "an unproven process-group stop must retain the rejected resume stream");
    } else {
      assert.ok(leasePhase === null || leasePhase === "released", `unexpected task lease state: ${leasePhase}`);
      assert.deepEqual(
        streamsAfterRejectedResume,
        streamsBeforeRejectedResume,
        "a proven process-group stop must clean up the rejected resume stream",
      );
    }
  },
);

test(
  "Detached runtime results are retrieved from another CLI process over a reused connection",
  { timeout: 300_000 },
  async (context) => {
    const fixture = await createRuntimeFixture(context);
    const { root, env, userRoot, daemonId } = fixture;
    const detachedProcess = runSpawnMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "stream prompt",
        "--detach",
      ]),
      detachedReceipt = detachedProcess.receipt,
      detachedRuntimeSessionId = String(detachedReceipt.runtimeSessionId);
    assert.equal(detachedProcess.status, 0, detachedProcess.stderr);
    assert.equal(detachedReceipt.nextAction, `ha runtime status ${detachedRuntimeSessionId} --wait`);
    assert.match(
      String(detachedReceipt.summary),
      new RegExp(`^wait: ha runtime status ${detachedRuntimeSessionId} --wait blocks until settlement`, "mu"),
    );
    const retrievalProcess = runSpawnMaybe(root, env, [
        "runtime",
        "status",
        detachedRuntimeSessionId,
        "--wait",
        "--no-stream",
      ]),
      retrievedText = String((retrievalProcess.receipt.result as Record<string, unknown>).text);
    assert.equal(retrievalProcess.status, 0, retrievalProcess.stderr);
    assert.equal(retrievalProcess.receipt.outcome, "succeeded");
    assert.equal(retrievedText, "final:stream prompt");
    assert.equal(Number.isInteger(detachedProcess.pid) && Number.isInteger(retrievalProcess.pid), true);
    assert.notEqual(
      detachedProcess.pid,
      retrievalProcess.pid,
      "detach and status --wait must execute in different CLI processes",
    );
    const readerReuse = await eventuallyRuntimeReaderReuse(userRoot, daemonId);
    context.diagnostic(
      `detach cross-process retrieval: ${JSON.stringify({ launcherPid: detachedProcess.pid, retrievalPid: retrievalProcess.pid, runtimeSessionId: detachedRuntimeSessionId, outcome: retrievalProcess.receipt.outcome, resultText: retrievedText, readerReuse })}`,
    );
  },
);

test(
  "ha agent run with CLAUDE_CODE_SESSION_ID hands off a bare-person lease and supports --recover-dispatch and --resume-dispatch",
  { timeout: 300_000 },
  async (context) => {
    const fixture = await createRuntimeFixture(context);
    await installIdentities(fixture.parent, fixture.root, fixture.env);
    const { root, env } = fixture,
      { taskId, executionId } = await seedTask(root, env, "claude-session-executor-recovery"),
      workerRelative = ".worktrees/worker-claude",
      humanEnv: NodeJS.ProcessEnv = { ...env },
      claudeEnv: NodeJS.ProcessEnv = {
        ...env,
        CLAUDE_CODE_SESSION_ID: "claude-session-e2e-1",
      };
    delete humanEnv.HARNESS_ACTOR;
    delete claudeEnv.HARNESS_ACTOR;
    mkdirSync(path.join(root, workerRelative), { recursive: true });
    await run(root, humanEnv, ["task", "start", taskId, "--execution-id", executionId]);
    const initialRun = await runMaybe(root, claudeEnv, [
      "agent",
      "run",
      "terra",
      "--task",
      taskId,
      "--cwd",
      workerRelative,
      "--prompt",
      "first claude session run",
      "--no-stream",
    ]);
    assert.equal(initialRun.status, 1, `${initialRun.stderr}\n${JSON.stringify(initialRun.receipt)}`);
    assert.notEqual(initialRun.receipt.code, "invalid_runtime_spawn", JSON.stringify(initialRun.receipt));
    assert.notEqual(initialRun.receipt.code, "lease_conflict", JSON.stringify(initialRun.receipt));
    assert.ok(initialRun.receipt.spawn, JSON.stringify(initialRun.receipt));
    const firstDispatchId = String((initialRun.receipt.spawn as Record<string, unknown>).dispatchId),
      firstSessionId = String(initialRun.receipt.runtimeSessionId);
    assert.ok(firstDispatchId.length > 0 && firstSessionId.length > 0, JSON.stringify(initialRun.receipt));
    assert.equal(initialRun.receipt.outcome, "stopped", JSON.stringify(initialRun.receipt));
    const shownBeforeRecover = JSON.parse(String((await run(root, humanEnv, ["task", "show", taskId])).evidence)) as {
        readonly revision: number;
      },
      revisionBeforeRecover = Number(shownBeforeRecover.revision);
    assert.equal(Number.isInteger(revisionBeforeRecover), true, JSON.stringify(shownBeforeRecover));
    const dispatchesAfterInitial = (await runMaybe(root, humanEnv, ["task", "dispatches", taskId])).receipt
      .dispatches as Array<Record<string, unknown>>;
    assert.equal(
      dispatchesAfterInitial.find((row) => row.dispatchId === firstDispatchId)?.status,
      "stopped",
      JSON.stringify(dispatchesAfterInitial),
    );
    const recoveredRun = await runMaybe(root, claudeEnv, [
      "agent",
      "run",
      "terra",
      "--task",
      taskId,
      "--cwd",
      workerRelative,
      "--recover-dispatch",
      firstDispatchId,
      "--execution-id",
      executionId,
      "--expected-version",
      String(revisionBeforeRecover),
      "--idempotency-key",
      "e2e-recover-1",
      "--prompt",
      "recover stopped claude worker",
      "--no-stream",
    ]);
    assert.equal(recoveredRun.status, 1, `${recoveredRun.stderr}\n${JSON.stringify(recoveredRun.receipt)}`);
    assert.notEqual(recoveredRun.receipt.code, "invalid_runtime_spawn", JSON.stringify(recoveredRun.receipt));
    assert.ok(recoveredRun.receipt.spawn, JSON.stringify(recoveredRun.receipt));
    const recoveredDispatchId = String((recoveredRun.receipt.spawn as Record<string, unknown>).dispatchId);
    assert.notEqual(recoveredDispatchId, firstDispatchId);
    assert.equal(recoveredRun.receipt.outcome, "stopped", JSON.stringify(recoveredRun.receipt));
    const recoveredHeader = readDispatchRecords(root, recoveredDispatchId)[0];
    assert.equal(recoveredHeader?.resumedFromDispatchId, undefined);
    const resumedRun = await runMaybe(root, claudeEnv, [
      "agent",
      "run",
      "terra",
      "--resume-dispatch",
      recoveredDispatchId,
      "--prompt",
      "continue after recovery",
      "--no-stream",
    ]);
    assert.equal(resumedRun.status, 1, `${resumedRun.stderr}\n${JSON.stringify(resumedRun.receipt)}`);
    assert.notEqual(resumedRun.receipt.code, "invalid_runtime_spawn", JSON.stringify(resumedRun.receipt));
    assert.ok(resumedRun.receipt.spawn, JSON.stringify(resumedRun.receipt));
    const resumedDispatchId = String((resumedRun.receipt.spawn as Record<string, unknown>).dispatchId),
      resumedHeader = readDispatchRecords(root, resumedDispatchId)[0];
    assert.equal(resumedHeader?.resumedFromDispatchId, recoveredDispatchId);
    context.diagnostic(
      `claude session e2e: ${JSON.stringify({ firstDispatchId, firstSessionId, recoveredDispatchId, resumedDispatchId })}`,
    );
  },
);
