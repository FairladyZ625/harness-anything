// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { cliDispatchError, humanError, renderDispatchRow } from "../src/cli-render.ts";
import { renderRuntimeStatus } from "../src/cli-runtime-auth.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";

test("task dispatch and runtime status renders expose provider attempt chains", () => {
  assert.match(
    renderDispatchRow({
      dispatchId: "dispatch-one",
      status: "failed",
      runtimeSessionId: "runtime-one",
      attemptIndex: 0,
      provider: { instance: "provider-a", model: "model-a" },
      classification: "provider_fault",
      fallbackState: "dispatched",
      lifecycle: { groupPhase: "running" },
      reason: "429",
    }),
    /attempt:0\tprovider:provider-a\tmodel:model-a\tclassification:provider_fault\tlifecycle:running/u,
  );
  assert.match(
    renderRuntimeStatus({
      session: {
        runtimeSessionId: "runtime-one",
        instanceId: "provider-a",
        providerSessionId: "thread-a",
        liveness: "exited",
        activity: { outcome: "failed", resultRef: "artifact:result" },
        attemptChain: {
          attemptGroupId: "attempt-one",
          attempts: [
            {
              attemptIndex: 0,
              provider: { instance: "provider-a", model: "model-a" },
              classification: "provider_fault",
              fallbackState: "dispatched",
              lifecycle: { groupPhase: "running" },
              reason: "429",
            },
          ],
        },
      },
    }),
    /ATTEMPT\tPROVIDER\tMODEL\tCLASSIFICATION\tLIFECYCLE\tREASON\n0\tprovider-a\tmodel-a\tprovider_fault\trunning\t429/u,
  );
});

test("an awaiting-ruling dispatch row shows the question and every option without --json", () => {
  const rendered = renderDispatchRow({
    dispatchId: "dispatch_25716c64031a31cc45f5e1d1",
    status: "stopped",
    runtimeSessionId: "runtime_0a434a41a367cfcf3e9c736f",
    classification: "awaiting_ruling",
    ruling: {
      question: "low 档含 GUI 改动时，是否仍必须通过 GUI 行为验收？",
      options: ["保留 GUI 验收（推荐）", "low 档不要求 GUI 验收"],
      path: "tasks/task_936005e17712d168d126f3273a-risk-tier-drives-flow/artifacts/rulings/dispatch_25716c64031a31cc45f5e1d1.md",
    },
  });
  assert.match(rendered, /classification:awaiting_ruling/u);
  assert.match(rendered, /ruling:low 档含 GUI 改动时，是否仍必须通过 GUI 行为验收？/u);
  assert.match(rendered, /options: 1\) 保留 GUI 验收（推荐） 2\) low 档不要求 GUI 验收/u);
  assert.match(
    rendered,
    /artifact: tasks\/task_936005e17712d168d126f3273a-risk-tier-drives-flow\/artifacts\/rulings\//u,
  );
  // A row with no ruling renders the field as absent rather than an empty claim.
  assert.match(renderDispatchRow({ dispatchId: "dispatch-two", status: "succeeded" }), /\truling:-$/u);
});

test("task dispatch receipts show the canonical squad run handle without inferring one from the roster", () => {
  const row = {
      dispatchId: "dispatch-one",
      status: "stopped",
      runtimeSessionId: "runtime-one",
      squadId: "fixture-squad",
    },
    squadRunId = "squad_0123456789abcdef01234567",
    squadChildTaskIds = ["task_two", "task_one"],
    owned = renderCliReceipt({ ok: true, dispatches: [{ ...row, squadRunId, squadChildTaskIds }] }),
    direct = renderCliReceipt({ ok: true, dispatches: [row] });
  assert.equal(owned.stream, "stdout");
  assert.match(owned.text, /\tsquad:fixture-squad\tsquad-run:squad_0123456789abcdef01234567\t/u);
  assert.match(owned.text, /\tsquad-children:task_two,task_one\t/u);
  assert.doesNotMatch(direct.text, /\tsquad-run:/u);
  assert.doesNotMatch(direct.text, /\tsquad-children:/u);
});

test("task dispatch rows render typed decision advisories with options and distribution", () => {
  const rendered = renderDispatchRow({
    dispatchId: "dispatch-one",
    status: "failed",
    runtimeSessionId: "runtime-one",
    advisories: [
      {
        pointId: "dispatch-stop-reason",
        questionVersion: "pilot2-choice-v2",
        evaluatedAt: "2026-10-19T01:02:03.000Z",
        selected: "environment_unavailable",
        distribution: { environment_unavailable: 0.9, insufficient_information: 0.1 },
        options: [
          { id: "environment_unavailable", text: "Environment unavailable" },
          { id: "insufficient_information", text: "Insufficient information" },
        ],
        provider: {
          providerId: "dp-openrouter-mercury",
          vendor: "openrouter",
          requestedModel: "model-a",
          resolvedModel: "model-a",
          modelVersion: null,
          providerRoute: null,
        },
        usage: { inputTokens: 12, outputTokens: 3, reportedCost: null },
        latencyMs: 24,
      },
    ],
  });
  assert.match(
    rendered,
    /advisories:\[\{"pointId":"dispatch-stop-reason".*"selected":"environment_unavailable".*"distribution":\{"environment_unavailable":0\.9.*"options":\[/u,
  );
  assert.match(rendered, /"evaluatedAt":"2026-10-19T01:02:03\.000Z"/u);
});

test("runtime status renders the actor that requested cancellation", () => {
  assert.match(
    renderRuntimeStatus({
      session: {
        runtimeSessionId: "runtime-cancelled",
        instanceId: "provider-a",
        providerSessionId: "thread-a",
        liveness: "exited",
        activity: {
          outcome: "cancelled",
          resultRef: "artifact:result",
          cancelledBy: {
            principal: { personId: "person-operator" },
            executor: { kind: "agent", id: "operator-session" },
          },
        },
      },
    }),
    /cancelled-by-principal: person-operator\ncancelled-by-executor: operator-session/u,
  );
});

test("runtime status names an unreachable provider with last progress and the raw error", () => {
  const unreachable = {
      state: "provider_unreachable",
      lastProgressAt: "2026-11-04T07:28:00.000Z",
      lastErrorAt: "2026-11-04T07:30:00.000Z",
      lastError: "Reconnecting... 5/5 (failed to connect to websocket: IO error: tls handshake eof)",
    },
    session = {
      runtimeSessionId: "runtime-stalled",
      instanceId: "provider-a",
      providerSessionId: "thread-a",
      liveness: "live",
      lifecycle: { groupPhase: "running" },
      activity: { outcome: null, resultRef: null, providerUnreachable: unreachable },
    };
  assert.match(
    renderRuntimeStatus({ session }),
    /lifecycle: running\noutcome: -\nresult: -\nprovider: provider_unreachable\nlast-progress: 2026-11-04T07:28:00\.000Z\nprovider-error-at: 2026-11-04T07:30:00\.000Z\nprovider-error: Reconnecting\.\.\. 5\/5 \(failed to connect/u,
  );
  assert.match(
    renderRuntimeStatus({ sessions: [session] }),
    /SESSION\tINSTANCE\tLIFECYCLE\tACTIVITY\tOUTCOME\tRESULT\nruntime-stalled\tprovider-a\trunning\tprovider_unreachable\t-\t-/u,
  );
});

test("CLI dispatch and nested receipt errors are handled by closed tagged branches", () => {
  assert.deepEqual(
    cliDispatchError({ error: new Error("start failed"), directCode: "daemon_start_failed", timeoutCode: null }),
    { code: "daemon_start_failed", hint: "start failed" },
  );
  assert.deepEqual(cliDispatchError({ error: "deadline", directCode: null, timeoutCode: "daemon_response_timeout" }), {
    code: "daemon_response_timeout",
    hint: "Local daemon request failed. Cause: deadline",
  });
  assert.deepEqual(
    cliDispatchError({
      error: new TypeError("Guidance argument ledgerPackagePath is missing"),
      directCode: null,
      timeoutCode: null,
      returnedReceipt: { ok: true, outcome: "applied", opId: "op-create", taskId: "task-created" },
    }),
    {
      code: "cli_render_failed",
      hint:
        "Daemon returned a receipt (outcome=applied, opId=op-create, taskId=task-created), but local receipt rendering failed. " +
        "Cause: Guidance argument ledgerPackagePath is missing",
    },
  );
  assert.deepEqual(humanError({ code: "top", nextAction: "repair" }), {
    code: "top",
    hint: "repair",
  });
  assert.deepEqual(
    humanError({
      code: "invalid_transition",
      nextAction: "refresh and retry",
      unmetCriteria: [
        {
          ref: "task-lifecycle-contract-support/revisionIssues",
          failureCode: "invalid_transition",
          explain: "Expected revision must match.",
        },
      ],
    }),
    {
      code: "invalid_transition",
      hint: "refresh and retry Unmet criteria: task-lifecycle-contract-support/revisionIssues — Expected revision must match.",
    },
  );
  assert.deepEqual(
    humanError({
      code: "squad_leader_failed",
      leader: { error: { code: "lease_conflict", hint: "release the holder" } },
    }),
    {
      code: "squad_leader_failed",
      hint: "Leader dispatch rejected: code=lease_conflict hint=release the holder",
    },
  );
});

test("a dispatch-review receipt names the reviewed task on every row", () => {
  const { text } = renderCliReceipt({
    ok: true,
    command: "task-dispatch-review",
    outcome: "applied",
    summary: "dispatch-review: 1 of 2 task(s) have a review dispatch.",
    dispatches: [
      {
        taskId: "task_one",
        agentId: "closeout-reviewer",
        instanceId: "review-first",
        dispatchId: "review-dispatch-one",
        runtimeSessionId: "runtime-one",
        outcome: "dispatched",
      },
      { taskId: "task_two", outcome: "failed", error: "no submitted execution" },
    ],
  });
  assert.match(text, /^task_one\tdispatched\tcloseout-reviewer\treview-first\treview-dispatch-one\truntime-one$/mu);
  assert.match(text, /^task_two\tfailed\tno submitted execution$/mu);
  assert.doesNotMatch(text, /undefined/u);
});

test("runtime status renders progressSummary in both single-session and overview modes", () => {
  const session = {
    runtimeSessionId: "runtime-progress",
    instanceId: "instance-codex",
    providerSessionId: "thread-p",
    liveness: "live",
    lifecycle: { groupPhase: "running" },
    activity: { outcome: null, resultRef: null },
    progressSummary: {
      elapsedSec: 185,
      sinceLastWorktreeChangeSec: 120,
      recentCommands: [
        { command: "Get-ChildItem .harness-test-logs", repeatCount: 3, lastObservedAt: "2026-12-09T00:03:00.000Z" },
      ],
      suspectedPollingLoop: true,
      activeChildProcesses: {
        available: true,
        processes: [{ pid: 9001, command: "npx vitest run", category: "test" }],
      },
    },
  };
  const singleText = renderRuntimeStatus({ session });
  assert.match(singleText, /elapsed-sec: 185/u);
  assert.match(singleText, /since-last-worktree-change-sec: 120/u);
  assert.match(singleText, /recent-commands: Get-ChildItem \.harness-test-logs \(x3\)/u);
  assert.match(singleText, /active-child-processes: \[test\] pid=9001 npx vitest run/u);

  const overviewText = renderRuntimeStatus({ sessions: [session] });
  assert.match(
    overviewText,
    /SESSION\tINSTANCE\tLIFECYCLE\tACTIVITY\tOUTCOME\tRESULT\tELAPSED_SEC\tWORKTREE_CHANGE_SEC\tRECENT_COMMANDS\tCHILD_PROCESSES/u,
  );
  assert.match(
    overviewText,
    /runtime-progress\tinstance-codex\trunning\t-\t-\t-\t185\t120\tGet-ChildItem \.harness-test-logs \(x3\) \[suspected-polling-loop\]\t\[test\] pid=9001 npx vitest run/u,
  );
});

test("a dispatch receipt renders which runtime instance was chosen and why", () => {
  const rendered = renderCliReceipt({
    schema: "command-receipt/v2",
    ok: true,
    command: "runtime-spawn",
    outcome: "applied",
    opId: "op-selection",
    runtimeSessionId: "runtime_one",
    dispatchId: "dispatch_one",
    steerSupported: false,
    runtimeSelection: {
      instanceId: "ds-bailian",
      basis: "exact-model",
      model: "deepseek-v4.1-flash",
      reason:
        "Instance ds-bailian (deepseek-harness) lists the declared model deepseek-v4.1-flash verbatim, " +
        "which ranks ahead of any instance matching it only case-insensitively.",
    },
  });
  assert.equal(rendered.stream, "stdout");
  assert.match(rendered.text, /^steerSupported: false$/mu);
  assert.match(
    rendered.text,
    /warning: runtime instance: ds-bailian \(exact-model\) — Instance ds-bailian \(deepseek-harness\) lists the declared model deepseek-v4\.1-flash verbatim/u,
  );
});

test("a receipt without a runtime selection gains no extra line", () => {
  const rendered = renderCliReceipt({
    schema: "command-receipt/v2",
    ok: true,
    command: "task-show",
    outcome: "applied",
    opId: "op-plain",
    evidence: JSON.stringify({ ok: true }),
  });
  assert.doesNotMatch(rendered.text, /runtime instance:/u);
});

test("a spawn or instance receipt renders only the effective native-search tier", () => {
  const spawn = renderCliReceipt({
    schema: "command-receipt/v2",
    ok: true,
    command: "runtime-spawn",
    outcome: "applied",
    opId: "op-web-search",
    webSearch: "live",
  });
  assert.match(spawn.text, /^web search: live$/mu);
  assert.doesNotMatch(spawn.text, /apiKey|credential|auth\.json/u);

  const instance = renderCliReceipt({
    schema: "command-receipt/v2",
    ok: true,
    command: "runtime-instance-show",
    outcome: "applied",
    opId: "op-instance",
    instance: { instanceId: "codex-web", configuration: { webSearch: "cached" } },
  });
  assert.match(instance.text, /^web search: cached$/mu);
});

test("dispatch row and runtime status render effective permission mode and source", () => {
  const rowText = renderDispatchRow({
    dispatchId: "dispatch-perm",
    status: "dispatched",
    runtimeSessionId: "runtime-perm",
    provider: { instance: "codex-a", model: "gpt-5" },
    lifecycle: { groupPhase: "running" },
    effectivePermissionMode: "read-only",
    requestedPermissionMode: "read-only",
    permissionModeSource: "dispatch",
  });
  assert.match(rowText, /\tpermission:read-only\tpermission-source:dispatch\t/u);

  const statusText = renderRuntimeStatus({
    session: {
      runtimeSessionId: "runtime-perm",
      instanceId: "codex-a",
      providerSessionId: "thread-perm",
      lifecycle: { groupPhase: "running" },
      activity: { outcome: "running", resultRef: null },
      effectivePermissionMode: "workspace-write",
      requestedPermissionMode: null,
      permissionModeSource: "default",
    },
  });
  assert.match(statusText, /^permission: workspace-write \(source: default, requested: -\)$/mu);
});
