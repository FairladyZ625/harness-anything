// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, realpathSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  livingDeliverableProtocol,
  taskPlanSection,
  taskPrPublicationNote,
  taskQueryGuidance,
} from "@harness-anything/daemon/internal/runtime-spawn-mission";
import { realizedTaskPlan as realizedPlan, realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import {
  assertTaskMissionPrompt,
  createRuntimeFixture,
  installIdentities,
  readDispatchRecords,
  readPublishedDispatch,
  recoverLatest,
  renderedRulingContract,
  run,
  runMaybe,
  seedTask,
  workerWorktreeBoundary,
  published,
} from "./runtime-cli.fixtures.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";

test(
  "CLI task plan, mission, risk advice, and assignment journeys share a daemon",
  { timeout: 300_000 },
  async (context) => {
    const { parent, root, env } = await createRuntimeFixture(context);

    await context.test(
      "CLI plan-file rejection directs repair to its input and the same create succeeds after repair",
      async (context) => {
        const taskId = "task_cli_plan_guidance",
          source = "plans/input.md",
          plan = realizedTaskPlan("CLI input repair"),
          args = ["task", "create", "--id", taskId, "--admin", "--title", "CLI input repair", "--plan-file", source];
        mkdirSync(path.join(root, "plans"));
        writeFileSync(path.join(root, source), plan.replace(/\n\n## Verification\n\n[^\n]+/u, ""));
        const rejected = await runMaybe(root, env, args);
        assert.equal(rejected.status, 1);
        assert.equal(rejected.receipt.code, "plan_placeholder");
        const rendered = renderCliReceipt(rejected.receipt).text;
        assert.match(rendered, /Edit plans\/input.md, then rerun ha task create/u);
        assert.match(rendered, /Verification/u);
        assert.doesNotMatch(rendered, /ha doc sync|Edit harness\/tasks/u);
        assert.equal((await runMaybe(root, env, ["task", "show", taskId])).status, 1);
        writeFileSync(path.join(root, source), plan);
        const created = await run(root, env, args);
        await published(root, env, created);
        const graph = await run(root, env, ["graph", taskId, "--depth", "1"]);
        assert.equal(graph.ok, true);
        const badDepth = await runMaybe(root, env, ["graph", taskId, "--depth", "17"]);
        assert.equal(badDepth.status, 2);
        assert.equal(badDepth.receipt.code, "invalid_field");
        const review = await runMaybe(root, env, [
          "task",
          "review-execution",
          taskId,
          "--review-id",
          "review-invalid-fields",
          "--json-input",
          JSON.stringify({
            schema: "review/v1",
            verdict: "approved",
            reason: "Checked input.",
            evidenceChecked: [source],
            findings: [],
            resolutions: [],
          }),
        ]);
        assert.equal(review.status, 1);
        assert.equal(review.receipt.code, "invalid_command");
        assert.match(renderCliReceipt(review.receipt).text, /Review JSON requires exactly/u);
        context.diagnostic(JSON.stringify({ rejected: rejected.receipt, created, graph, review: review.receipt }));
      },
    );

    // The old sequence needed a manual copy: artifact add refused an outside source, and the mission
    // file could then only be updated by hand. This is the one path the errors now point at.
    await context.test(
      "a scratchpad mission is published, edited, and dispatched by name without a manual copy",
      async () => {
        await installIdentities(parent, root, env);
        const { taskId, executionId, packagePath } = await seedTask(root, env, "mission-write"),
          publishedMission = path.join(root, packagePath, "artifacts", "missions", "w1.md");
        await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);

        const scratchpad = path.join(parent, "scratch-w1.md");
        writeFileSync(scratchpad, "mission v1\n");
        const added = await run(root, env, [
          "task",
          "artifact",
          "add",
          taskId,
          "--source",
          scratchpad,
          "--destination",
          "artifacts/missions/w1.md",
        ]);
        assert.equal(added.outcome, "applied", JSON.stringify(added));
        await published(root, env, added);
        assert.equal(readFileSync(publishedMission, "utf8"), "mission v1\n");

        writeFileSync(publishedMission, "mission v2\n");
        const synced = await runMaybe(root, env, [
          "doc",
          "sync",
          "--submit",
          "--path",
          `${packagePath}/artifacts/missions/w1.md`,
        ]);
        assert.equal(synced.status, 0, synced.stderr);
        assert.ok(["applied", "no_changes"].includes(String(synced.receipt.outcome)), JSON.stringify(synced.receipt));

        const preview = await runMaybe(root, env, [
          "agent",
          "run",
          "terra",
          "--task",
          taskId,
          "--mission",
          "w1",
          "--dry-run",
          "--no-stream",
        ]);
        assert.equal(preview.status, 0, `${preview.stderr}\n${JSON.stringify(preview.receipt)}`);
        assert.equal(preview.receipt.schema, "agent-dispatch-preview/v1", JSON.stringify(preview.receipt));
        assert.match(String(preview.receipt.prompt), /mission v2/u);
        assert.doesNotMatch(String(preview.receipt.prompt), /mission v1/u);
      },
    );

    await context.test(
      "task start returns non-blocking structured risk-tier advice for a low lightweight task",
      async () => {
        const taskId = "task-start-risk-advice",
          created = await run(root, env, [
            "task",
            "create",
            "--id",
            taskId,
            "--admin",
            "--title",
            "Task start risk advice",
            "--risk-tier",
            "low",
          ]),
          packagePath = String(created.workspacePackagePath);
        await published(root, env, created);
        writeFileSync(path.join(root, packagePath, "task_plan.md"), realizedTaskPlan("Task start risk advice"));
        await run(root, env, ["doc", "sync", "--submit", "--path", `${packagePath}/task_plan.md`]);

        const started = await run(root, env, ["task", "start", taskId, "--execution-id", "exec-start-risk-advice"]),
          advice = started.riskTierAdvice as Record<string, unknown>;
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        assert.deepEqual(Object.keys(advice).sort(), [
          "declaredTier",
          "profileId",
          "reasons",
          "schema",
          "suggestedTier",
        ]);
        assert.equal(advice.schema, "task-risk-tier-advice/v1");
        assert.equal(advice.declaredTier, "low");
        assert.equal(advice.suggestedTier, "low");
        assert.equal(advice.profileId, "lightweight");
        assert.ok(Array.isArray(advice.reasons) && advice.reasons.length > 0);
        assert.match(renderCliReceipt(started).text, /risk tier suggestion: low \(profile: lightweight\)/u);

        const rejoined = await run(root, env, ["task", "start", taskId]);
        assert.equal(rejoined.outcome, "no_changes", JSON.stringify(rejoined));
        assert.deepEqual(rejoined.riskTierAdvice, advice, "joining the active execution also returns its advice");
      },
    );

    await context.test("CLI assignment freezes expiry and a center start preserves it across release", async () => {
      const { taskId, executionId } = await seedTask(root, env, "assignment");
      const show = async () => JSON.parse(String((await run(root, env, ["task", "show", taskId])).evidence));
      const before = await show();
      const assigned = await run(root, env, [
        "task",
        "assign",
        taskId,
        "--person",
        "owner",
        "--expected-version",
        String(before.revision),
      ]);
      assert.equal(assigned.outcome, "applied");
      const after = await show();
      assert.equal(after.task.assignment.assignee.personId, "owner");
      const expiresAt = after.task.assignment.expiresAt;
      assert.ok(Date.parse(expiresAt) > Date.now() + 23 * 60 * 60 * 1000);
      const conflict = await runMaybe(root, env, [
        "task",
        "unassign",
        taskId,
        "--expected-version",
        String(before.revision),
      ]);
      assert.notEqual(conflict.status, 0);
      await run(root, { ...env, HARNESS_ACTOR: "" }, ["settings", "update", "--task-assignment-ttl-ms", "3600000"]);
      assert.equal((await show()).task.assignment.expiresAt, expiresAt);
      await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const rejected = await runMaybe(root, env, [
        "task",
        "unassign",
        taskId,
        "--expected-version",
        String((await show()).revision),
      ]);
      assert.notEqual(rejected.status, 0);
      await run(root, env, ["task", "release", taskId]);
      assert.equal((await show()).task.assignment.expiresAt, expiresAt);
      await run(root, env, ["task", "unassign", taskId, "--expected-version", String((await show()).revision)]);
      assert.equal((await show()).task.assignment, null);
    });
  },
);

test(
  "Delegated dispatches archive identity, mission and separate reports and reject invalid delegates",
  { timeout: 300_000 },
  async (context) => {
    const fixture = await createRuntimeFixture(context);
    const { parent, root, env, userRoot, daemonId } = fixture;
    await installIdentities(parent, root, env);
    // The stub worker completes its provider turn but never commits, so every task-bound dispatch in
    // this file settles stopped and each wait/report command honestly exits 1 (F-4C182EEE).
    const runStopped = async (args: readonly string[]): Promise<Record<string, unknown>> => {
      const result = await runMaybe(root, env, args);
      assert.equal(result.status, 1, `${result.stderr}\n${JSON.stringify(result.receipt)}`);
      return result.receipt;
    };
    const { taskId, executionId, packagePath, artifactRoot } = await seedTask(root, env, "archive");
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const first = await runStopped([
      "agent",
      "run",
      "terra",
      "--prompt",
      "first report",
      "--cwd",
      ".",
      "--task",
      taskId,
      "--no-stream",
    ]);
    const firstDispatchId = String((first.spawn as Record<string, unknown>).dispatchId);
    await readPublishedDispatch(path.join(artifactRoot, "dispatches", `${firstDispatchId}.json`));
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const assembledPromptPrefix =
        "# Agent Identity: Terra (terra)\n\nReview precisely.\n\n# Harness Execution Discipline",
      boundArgs = [
        "agent",
        "run",
        "fable",
        "--to",
        "terra",
        "--prompt",
        "bound prompt",
        "--cwd",
        ".",
        "--task",
        taskId,
        ...(await recoverLatest(root, env, taskId)),
        "--no-stream",
      ],
      bound = await runStopped(boundArgs),
      boundSpawn = bound.spawn as Record<string, unknown>,
      boundDispatchId = String(boundSpawn.dispatchId),
      boundDispatch = JSON.parse(
        await readPublishedDispatch(path.join(artifactRoot, "dispatches", `${boundDispatchId}.json`)),
      ) as Record<string, unknown>;
    // #4376: a caller that lost the first receipt retries the same recovery through the real CLI and
    // daemon RPC; it gets the receipt of the dispatch already produced, and no second worker runs.
    const boundReplay = await runMaybe(root, env, boundArgs),
      boundReplaySpawn = boundReplay.receipt.spawn as Record<string, unknown> | undefined;
    assert.equal(boundReplaySpawn?.dispatchId, boundDispatchId, JSON.stringify(boundReplay.receipt));
    assert.equal(boundReplaySpawn?.opId, boundSpawn.opId, "the replay answers with the original operation");
    assert.equal(boundReplaySpawn?.status, "accepted_durable", JSON.stringify(boundReplaySpawn));
    assert.equal((boundReplaySpawn?.recovery as Record<string, unknown> | undefined)?.replayed, true);
    assert.equal(
      ((await runMaybe(root, env, ["task", "dispatches", taskId])).receipt.dispatches as Array<Record<string, unknown>>)
        .length,
      2,
      "the replay leaves the first and the recovered dispatch only",
    );
    const assembledPrompt = await readPublishedDispatch(path.join(artifactRoot, "missions", `${boundDispatchId}.md`));
    assert.ok(assembledPrompt.startsWith(assembledPromptPrefix), assembledPrompt);
    assert.match(assembledPrompt, /# Worker Role/u);
    assertTaskMissionPrompt(assembledPrompt, {
      repoId: "runtime-cli",
      taskId,
      workerRoot: realpathSync(root),
      taskPackageRoot: path.join(realpathSync(root), packagePath),
      daemonUserRoot: userRoot,
      daemonId,
      runtimeSessionId: String(bound.runtimeSessionId),
      mission: `${taskPlanSection(realizedPlan("archive"))}\n\n${taskQueryGuidance(taskId)}\n\n${renderedRulingContract(boundDispatchId)}\n\n${workerWorktreeBoundary}\n\n本任务的提交将由评审员 closeout-reviewer 审查（内置默认）。提交即自动派评审；预算未耗尽时 changes_requested 会回到本轮返工并携带评审报告，预算耗尽后由业主使用 ha task rework <task-id> --reason <why> 退回。\n\n${livingDeliverableProtocol("baseline")!}\n\n${taskPrPublicationNote}\n\nbound prompt`,
      continuationContext: true,
    });
    assert.ok(
      assembledPrompt.indexOf("# Worker Role") < assembledPrompt.indexOf("prompt://review") &&
        assembledPrompt.indexOf("prompt://review") < assembledPrompt.indexOf("# Standard Task") &&
        assembledPrompt.indexOf("# Standard Task") < assembledPrompt.indexOf("# Mission"),
      "a squad-delegated worker must keep its role, prompts, and preset through the real CLI",
    );
    const sameNamedReportDispatches = [firstDispatchId, boundDispatchId],
      sameNamedReportPaths = sameNamedReportDispatches.map((dispatchId) =>
        path.join(artifactRoot, "reports", `${dispatchId}.md`),
      ),
      sameNamedReportArchives = sameNamedReportDispatches.map(
        (dispatchId) =>
          JSON.parse(readFileSync(path.join(artifactRoot, "dispatches", `${dispatchId}.json`), "utf8")) as Record<
            string,
            unknown
          >,
      );
    const evidenceRoot = path.join(root, packagePath, "artifacts", "dispatches", boundDispatchId);
    assert.equal(existsSync(path.join(evidenceRoot, "stream.jsonl")), true, "abnormal stream evidence is published");
    assert.equal(
      existsSync(path.join(evidenceRoot, "request-trace.json")),
      true,
      "abnormal settlement publishes the correlation trace",
    );
    assert.notEqual(firstDispatchId, boundDispatchId, "independent runtime reports must not share an artifact key");
    assert.equal(sameNamedReportPaths.every(existsSync), true, "each runtime report must remain materialized");
    assert.equal(
      sameNamedReportArchives.every(
        (archive, index) =>
          archive.dispatchId === sameNamedReportDispatches[index] &&
          archive.taskId === taskId &&
          archive.executionId === executionId,
      ),
      true,
      "each dispatch-scoped report must retain its own Task execution owner",
    );
    assert.notEqual(
      readFileSync(sameNamedReportPaths[0]!, "utf8"),
      readFileSync(sameNamedReportPaths[1]!, "utf8"),
      "separate report bodies must not overwrite one another",
    );
    assert.equal(
      await readPublishedDispatch(path.join(artifactRoot, "reports", `${boundDispatchId}.md`)),
      `final:${assembledPrompt}`,
    );
    assert.deepEqual(boundDispatch, {
      schema: "runtime-dispatch/v1",
      dispatchId: boundDispatchId,
      taskId,
      executionId,
      agentId: "terra",
      agentName: "Terra",
      delegatedByAgentId: "fable",
      delegatedByAgentName: "Fable",
      squadId: "core-squad",
      instanceId: "cli-worker",
      model: "runtime-test-model",
      reasoningEffort: null,
      fast: false,
      cwd: realpathSync(root),
      missionRef: `${packagePath.replace(/^harness\//u, "")}/artifacts/missions/${boundDispatchId}.md`,
      runtimeSessionId: bound.runtimeSessionId,
      providerSessionId: "provider-cli-session",
      startedAt: boundDispatch.startedAt,
      endedAt: boundDispatch.endedAt,
      outcome: "stopped",
      exitCode: 0,
      lastConclusion: `final:${assembledPrompt}`.trim().slice(0, 8_192),
      exitHead: null,
      resultRef: (bound.result as Record<string, unknown>).ref,
      eventStreamRef: `file:.harness/runtime/dispatches/${boundDispatchId}.jsonl`,
      // A task-bound worker that exits stopped is an abnormal terminal in this task's contract, so
      // settlement publishes the redacted stream and correlation trace beside the dispatch record.
      forensicsRef: {
        stream: `${packagePath.replace(/^harness\//u, "")}/artifacts/dispatches/${boundDispatchId}/stream.jsonl`,
        requestTrace: `${packagePath.replace(/^harness\//u, "")}/artifacts/dispatches/${boundDispatchId}/request-trace.json`,
      },
      attemptGroupId: boundDispatchId,
      attemptIndex: 0,
      provider: { instance: "cli-worker", model: "runtime-test-model" },
      classification: "worker_stop",
      reason: "Worker stopped after a normal exit without a submitted delivery.",
    });
    assert.match(String(boundDispatch.startedAt), /^\d{4}-\d{2}-\d{2}T/u);
    assert.match(String(boundDispatch.endedAt), /^\d{4}-\d{2}-\d{2}T/u);
    assert.doesNotMatch(JSON.stringify(boundDispatch), /(?:OPENAI_API_KEY|sk-runtime-secret-1234567890)/u);
    assert.ok(readDispatchRecords(root, boundDispatchId).length > 0);
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const dispatchRow = (
      (await runStopped(["task", "dispatches", taskId])).dispatches as Array<Record<string, unknown>>
    ).find((row) => row.dispatchId === boundDispatchId);
    assert.deepEqual(
      dispatchRow && {
        agentId: dispatchRow.agentId,
        delegatedByAgentId: dispatchRow.delegatedByAgentId,
        squadId: dispatchRow.squadId,
      },
      { agentId: "terra", delegatedByAgentId: "fable", squadId: "core-squad" },
    );
    const outsider = await runMaybe(root, env, [
      "agent",
      "run",
      "fable",
      "--to",
      "outsider",
      "--prompt",
      "reject outsider",
      "--cwd",
      ".",
      "--task",
      taskId,
      ...(await recoverLatest(root, env, taskId)),
      "--no-stream",
    ]);
    assert.equal(outsider.status, 1);
    assert.equal(outsider.receipt.code, "squad_member_not_found");
    // An explicit instance pin must still serve the target Agent's declaration; a foreign
    // runtime kind cannot be borrowed by naming the instance directly.
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const crossKind = await runMaybe(root, env, [
      "agent",
      "run",
      "fable",
      "--to",
      "opencode-worker",
      "--instance",
      "cli-worker",
      "--prompt",
      "cross-kind dispatch",
      "--cwd",
      ".",
      "--task",
      taskId,
      ...(await recoverLatest(root, env, taskId)),
      "--no-stream",
    ]);
    assert.equal(crossKind.status, 1, JSON.stringify(crossKind));
    assert.equal(crossKind.receipt.code, "agent_runtime_unavailable", JSON.stringify(crossKind));
  },
);

test(
  "Named missions reject invalid inputs and task-derived missions carry dispatch preconditions",
  { timeout: 300_000 },
  async (context) => {
    const fixture = await createRuntimeFixture(context);
    const { parent, root, env, userRoot, daemonId } = fixture;
    await installIdentities(parent, root, env);
    const { taskId, executionId, packagePath, artifactRoot } = await seedTask(root, env, "mission");
    const stopGuidance = (dispatchId: string) =>
      `\n\nTask ${taskId} is not submitted: the worker exited without a submitted delivery. ` +
      `Recover the stopped worker with: ha agent run terra --task ${taskId} --recover-dispatch ${dispatchId} ` +
      `--execution-id ${executionId} --expected-version <revision> --idempotency-key <key>`;
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const existingMissionPath = `${packagePath}/artifacts/missions/existing-mission.md`;
    const pathLikeMission = await runMaybe(root, env, [
      "agent",
      "run",
      "terra",
      "--mission",
      existingMissionPath,
      "--cwd",
      ".",
      "--task",
      taskId,
      ...(await recoverLatest(root, env, taskId)),
      "--no-stream",
    ]);
    assert.equal(pathLikeMission.status, 1);
    assert.equal(pathLikeMission.receipt.code, "invalid_runtime_mission");
    assert.deepEqual(pathLikeMission.receipt.diagnostic, {
      kind: "validation",
      entity: "runtime mission",
      field: "mission",
      actual: "path-like value",
      expectation:
        "Expected a bare mission id. Publish the text as a mission document with " +
        "ha task artifact add <task-id> --source <file> --destination artifacts/missions/<name>.md, " +
        "then retry ha agent run <agent-id> --task <task-id> --mission <name>; " +
        "update a published mission at its package path with ha doc sync --submit --path <task-package>/artifacts/missions/<name>.md.",
    });
    context.diagnostic(`invalid_runtime_mission receipt=${JSON.stringify(pathLikeMission.receipt)}`);
    // The unavailable rejection is only deterministic while the file is absent: once it exists on
    // disk, the WAL materializer's authored-candidate settlement may auto-submit it after any
    // flush, racing both this rejection and a doc status that expects "eligible".
    const unsyncedMission = await runMaybe(root, env, [
      "agent",
      "run",
      "terra",
      "--mission",
      "existing-mission",
      "--cwd",
      ".",
      "--task",
      taskId,
      ...(await recoverLatest(root, env, taskId)),
      "--no-stream",
    ]);
    assert.equal(unsyncedMission.status, 1);
    assert.equal(unsyncedMission.receipt.code, "runtime_mission_unavailable");
    mkdirSync(path.join(artifactRoot, "missions"), { recursive: true });
    writeFileSync(path.join(root, existingMissionPath), "existing mission");
    // Manual sync stays the tested path; a concurrent authored-candidate settlement may have won
    // the write, which the receipt reports as no_changes — both outcomes leave the doc clean.
    const missionSync = await run(root, env, ["doc", "sync", "--submit", "--path", existingMissionPath]);
    assert.match(
      String((await run(root, env, ["doc", "status", "--path", existingMissionPath])).evidence),
      /"state":"clean"/u,
    );
    const promptFile = await runMaybe(root, env, [
      "agent",
      "run",
      "terra",
      "--prompt-file",
      path.join(packagePath, "artifacts", "missions", "existing-mission.md"),
      "--cwd",
      ".",
      "--task",
      taskId,
      ...(await recoverLatest(root, env, taskId)),
      "--no-stream",
    ]);
    assert.equal(promptFile.status, 1, JSON.stringify(promptFile));
    assert.ok(promptFile.receipt.spawn, JSON.stringify(promptFile.receipt));
    const promptFileDispatchId = String((promptFile.receipt.spawn as Record<string, unknown>).dispatchId);
    assert.ok(
      String((promptFile.receipt.result as Record<string, unknown>).text).endsWith(
        `# Assigned Mission\n${taskPlanSection(realizedPlan("mission"))}\n\n${taskQueryGuidance(taskId)}\n\n` +
          `${renderedRulingContract(promptFileDispatchId)}\n\n` +
          `${workerWorktreeBoundary}\n\n` +
          // dec_E369B861 CH3: explicit prompts and derived missions both name the reviewer.
          `本任务的提交将由评审员 closeout-reviewer 审查（内置默认）。提交即自动派评审；预算未耗尽时 changes_requested 会回到本轮返工并携带评审报告，预算耗尽后由业主使用 ha task rework <task-id> --reason <why> 退回。` +
          `\n\n${livingDeliverableProtocol("baseline")!}\n\n${taskPrPublicationNote}\n\nexisting mission` +
          stopGuidance(promptFileDispatchId),
      ),
    );
    const reused = await runMaybe(root, env, [
        "agent",
        "run",
        "terra",
        "--mission",
        "existing-mission",
        "--cwd",
        ".",
        "--task",
        taskId,
        ...(await recoverLatest(root, env, taskId)),
        "--no-stream",
      ]),
      reusedDispatchId = String((reused.receipt.spawn as Record<string, unknown>).dispatchId),
      reusedDispatch = JSON.parse(
        await readPublishedDispatch(path.join(artifactRoot, "dispatches", `${reusedDispatchId}.json`)),
      ) as Record<string, unknown>;
    // The mission and report publish after the dispatch record, so they are awaited the same way.
    const reusedMission = await readPublishedDispatch(path.join(artifactRoot, "missions", `${reusedDispatchId}.md`)),
      reusedReport = await readPublishedDispatch(path.join(artifactRoot, "reports", `${reusedDispatchId}.md`));
    context.diagnostic(
      `hand-written mission route: ${JSON.stringify({
        before: {
          outcome: unsyncedMission.receipt.outcome,
          code: unsyncedMission.receipt.code,
          diagnostic: unsyncedMission.receipt.diagnostic,
        },
        sync: { outcome: missionSync.outcome, summary: missionSync.summary },
        after: { outcome: reused.receipt.outcome, dispatchId: reusedDispatchId },
      })}`,
    );
    assert.equal(
      reusedDispatch.missionRef,
      `${packagePath.replace(/^harness\//u, "")}/artifacts/missions/${reusedDispatchId}.md`,
    );
    assert.deepEqual(
      readdirSync(path.join(artifactRoot, "missions")).sort(),
      ["existing-mission.md", `${promptFileDispatchId}.md`, `${reusedDispatchId}.md`].sort(),
    );
    assert.equal(reusedReport, `final:${reusedMission}${stopGuidance(reusedDispatchId)}`);
    assertTaskMissionPrompt(reusedMission, {
      repoId: "runtime-cli",
      taskId,
      workerRoot: realpathSync(root),
      taskPackageRoot: path.join(realpathSync(root), packagePath),
      daemonUserRoot: userRoot,
      daemonId,
      runtimeSessionId: String(reused.receipt.runtimeSessionId),
      mission:
        `${taskPlanSection(realizedPlan("mission"), path.join(realpathSync(root), packagePath))}\n\n` +
        `${taskQueryGuidance(taskId)}\n\n${renderedRulingContract(reusedDispatchId)}\n\n` +
        `${workerWorktreeBoundary}\n\n` +
        // dec_E369B861 CH3: the worker mission names who reviews the next submitted cut.
        `本任务的提交将由评审员 closeout-reviewer 审查（内置默认）。提交即自动派评审；预算未耗尽时 changes_requested 会回到本轮返工并携带评审报告，预算耗尽后由业主使用 ha task rework <task-id> --reason <why> 退回。` +
        `\n\n${livingDeliverableProtocol("baseline")!}\n\n` +
        `${taskPrPublicationNote}\n\n# Mission: existing-mission\n\nexisting mission`,
      continuationContext: true,
    });
    await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const taskPackage = path.join(realpathSync(root), packagePath);
    // The task-derived mission run also settles stopped (no delivery), so it exits 1 with its result.
    const derived = await runMaybe(root, env, [
        "agent",
        "run",
        "terra",
        "--task",
        taskId,
        ...(await recoverLatest(root, env, taskId)),
        "--cwd",
        ".",
        "--no-stream",
      ]),
      derivedText = String((derived.receipt.result as Record<string, unknown>).text),
      derivedMission =
        `${taskPlanSection(realizedPlan("mission"), taskPackage)}\n\n` +
        taskQueryGuidance(taskId) +
        "\n\n" +
        renderedRulingContract(String((derived.receipt.spawn as Record<string, unknown>).dispatchId)) +
        "\n\n" +
        workerWorktreeBoundary +
        "\n\n" +
        // dec_E369B861 CH3: the derived worker mission names who reviews the next submitted cut.
        "本任务的提交将由评审员 closeout-reviewer 审查（内置默认）。提交即自动派评审；预算未耗尽时 changes_requested 会回到本轮返工并携带评审报告，预算耗尽后由业主使用 ha task rework <task-id> --reason <why> 退回。" +
        "\n\n" +
        livingDeliverableProtocol("baseline")! +
        "\n\n" +
        taskPrPublicationNote;
    assert.match(
      derivedText,
      /^final:# Agent Identity: Terra \(terra\).*# Harness Execution Discipline.*# Worker Role/su,
    );
    const derivedStop = stopGuidance(String((derived.receipt.spawn as Record<string, unknown>).dispatchId));
    assert.ok(derivedText.endsWith(derivedStop), "an unsubmitted exit must carry its continuation entry");
    assertTaskMissionPrompt(derivedText.slice("final:".length, -derivedStop.length), {
      repoId: "runtime-cli",
      taskId,
      workerRoot: realpathSync(root),
      taskPackageRoot: taskPackage,
      daemonUserRoot: userRoot,
      daemonId,
      runtimeSessionId: String(derived.receipt.runtimeSessionId),
      mission: derivedMission,
      continuationContext: true,
    });
    assert.equal(derivedText.includes("Review precisely."), true);
  },
);
