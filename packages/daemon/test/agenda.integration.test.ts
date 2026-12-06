// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { makeTaskEventReader } from "@harness-anything/storage";
import { reviewDispatchKey } from "@harness-anything/application/queries";
import type { ExecutionV1 } from "@harness-anything/kernel";

import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import {
  canonicalRoot,
  workspaceId,
  type DaemonAgendaResult,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";

import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const ciBin = mkdtempSync(path.join(tmpdir(), "ha-submit-ci-bin-"));
const originalPath = process.env.PATH;
before(() => {
  writeProviderExecutable(
    path.join(ciBin, "gh"),
    'if (process.argv[2] !== "run" || process.argv[3] !== "list") process.exit(1); console.log("[]");\n',
  );
  process.env.PATH = `${ciBin}${path.delimiter}${originalPath ?? ""}`;
});
after(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  removeTempRepository(ciBin);
});

const actor = { principal: { personId: "person-agenda" }, executor: { kind: "agent", id: "codex-sol" } } as const;
const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");

function writeReviewReport(rootDir: string, packagePath: string, reviewId: string): void {
  const stem = reviewId.startsWith("review-") ? reviewId.slice("review-".length) : reviewId,
    report = path.join(rootDir, "harness", packagePath, "artifacts", "reports", `${stem}.md`);
  mkdirSync(path.dirname(report), { recursive: true });
  writeFileSync(report, `# Review ${reviewId}\n\nPhysical review findings.\n`);
}

test("agenda projects an empty ledger without synthetic state", async () => {
  await withCell("agenda-empty", async (cell) => {
    const agenda = await cell.read("repo.agenda.read");
    assert.deepEqual(
      {
        inFlight: agenda.inFlight,
        awaitingRework: agenda.awaitingRework,
        awaitingAdjudication: agenda.awaitingAdjudication,
        underReview: agenda.underReview,
        decisionReviewInProgress: agenda.decisionReviewInProgress,
        awaitingDecisionReview: agenda.awaitingDecisionReview,
        awaitingDecision: agenda.awaitingDecision,
        waitingOnOthers: agenda.waitingOnOthers,
        dispatchable: agenda.dispatchable,
      },
      {
        inFlight: [],
        awaitingRework: [],
        awaitingAdjudication: [],
        underReview: [],
        decisionReviewInProgress: [],
        awaitingDecisionReview: [],
        awaitingDecision: [],
        waitingOnOthers: [],
        dispatchable: [],
      },
    );
    assert.match(
      agenda.summary,
      /等你处理 \(0\)[\s\S]*待评审 Decision \(0\)[\s\S]*待裁 Decision \(0\)[\s\S]*在飞线 \(0\)[\s\S]*待派审 \(0\)[\s\S]*评审中 \(0\)[\s\S]*球在别人手里 \(0\)[\s\S]*可派队列 \(0\)/u,
    );
  });
});

test("agenda reports active write-surface overlaps on both task sides", async () => {
  await withCell("agenda-surface-overlap", async (cell, rootDir) => {
    const createActiveTask = async (taskId: string, writePath: string) => {
      const created = await cell.run({ kind: "task-create", taskId, title: taskId }, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(
        rootDir,
        String(created.packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        taskId,
      );
      await setTaskExecutionSurface(rootDir, cell, String(created.packagePath), writePath);
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: `exe_${taskId}` }, binding)).outcome,
        "applied",
      );
    };
    await createActiveTask("task_overlap_left", "packages/shared.ts");
    await createActiveTask("task_overlap_right", "packages/shared.ts");
    await createActiveTask("task_overlap_clear", "packages/other.ts");

    const agenda = await cell.read("repo.agenda.read", { limit: 50 });
    assert.deepEqual(
      agenda.surfaceOverlaps?.map(({ taskId, targetTaskId, paths, confidence }) => [
        taskId,
        targetTaskId,
        paths,
        confidence,
      ]),
      [
        ["task_overlap_left", "task_overlap_right", ["packages/shared.ts"], "high"],
        ["task_overlap_right", "task_overlap_left", ["packages/shared.ts"], "high"],
      ],
    );
    assert.match(agenda.summary, /task_overlap_left ↔ task_overlap_right/u);
    assert.match(agenda.summary, /task_overlap_right ↔ task_overlap_left/u);
  });
});

test("agenda omits empty overlap data and text when active plans are disjoint", async () => {
  await withCell("agenda-no-surface-overlap", async (cell, rootDir) => {
    for (const [taskId, writePath] of [
      ["task_overlap_first", "packages/first.ts"],
      ["task_overlap_second", "packages/second.ts"],
    ]) {
      const created = await cell.run({ kind: "task-create", taskId, title: taskId }, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(
        rootDir,
        String(created.packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        taskId,
      );
      await setTaskExecutionSurface(rootDir, cell, String(created.packagePath), writePath);
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: `exe_${taskId}` }, binding)).outcome,
        "applied",
      );
    }

    const agenda = await cell.read("repo.agenda.read", { limit: 50 });
    assert.equal(Object.hasOwn(agenda, "surfaceOverlaps"), false);
    assert.equal(Object.hasOwn(agenda, "surfaceOverlapsTruncated"), false);
    assert.doesNotMatch(agenda.summary, /在制写面重叠/u);
  });
});

test("agenda and task list keep a pinned submitted task visible for owner adjudication", async () => {
  await withCell("agenda-submitted", async (cell, rootDir) => {
    const taskId = "task_submitted_pinned",
      executionId = "exe_submitted_pinned",
      created = await cell.run({ kind: "task-create", taskId, title: "Submitted pinned", riskTier: "low" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    const packagePath = String((created as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
    );
    assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied");
    commitTaskDelivery(rootDir, taskId);
    assert.equal((await cell.run({ kind: "entity-pin", entityRef: `task/${taskId}` }, binding)).outcome, "applied");
    writeFileSync(
      path.join(rootDir, "harness", packagePath, "closeout.md"),
      `# Closeout\n\n## Summary\n\nSubmitted agenda fixture ${git(rootDir, "rev-parse", "fixture-delivery")} is ready.\n\n## Verification\n\nIntegration assertions cover submitted visibility.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nTask list and agenda share the lifecycle projection.\n`,
    );
    assert.equal((await cell.run({ kind: "task-submit", taskId, executionId }, binding)).outcome, "applied");

    const agenda = await cell.read("repo.agenda.read", { limit: 50 }),
      submitted = await cell.read("repo.tasks.list", { status: "submitted" });
    assert.equal(
      agenda.pinnedEntities.some(({ ref }) => ref === `task/${taskId}`),
      true,
    );
    assert.equal(
      agenda.awaitingAdjudication.some((row) => row.taskId === taskId && row.executionId === executionId && row.pinned),
      true,
    );
    assert.deepEqual(
      submitted.rows.map((row) => row.taskId),
      [taskId],
    );
  });
});

test("agenda splits awaiting work by next action, pins first, and rejects a missing task pin", async () => {
  await withCell("agenda-four-groups", async (cell, rootDir) => {
    const createdTasks = new Map<string, string>();
    for (const [taskId, title] of [
      ["task_active", "Active pinned"],
      ["task_dispatch", "Dispatch"],
      ["task_dispatch_pinned", "Dispatch pinned"],
      ["task_blocked", "Explicitly blocked"],
      ["task_wait", "Waits on dependency"],
      ["task_dependency", "Dependency"],
      ["task_review", "Review pending"],
      ["task_wait_adjudicate", "Submitted, awaiting adjudication"],
      ["task_returned", "Returned for rework"],
    ] as const) {
      const created = await cell.run(
        { kind: "task-create", taskId, title, ...(taskId === "task_wait_adjudicate" ? { riskTier: "low" } : {}) },
        binding,
      );
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      createdTasks.set(taskId, String((created as Record<string, unknown>).packagePath));
    }
    for (const taskId of ["task_active", "task_review", "task_wait_adjudicate", "task_returned"])
      await realizeTaskPlanFixture(rootDir, createdTasks.get(taskId)!, (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
    assert.equal(
      (await cell.run({ kind: "task-start", taskId: "task_active", executionId: "exe_active" }, binding)).outcome,
      "applied",
    );
    const activePin = await cell.run({ kind: "entity-pin", entityRef: "task/task_active" }, binding);
    assert.equal(activePin.outcome, "applied", JSON.stringify(activePin));
    assert.equal(
      (await cell.run({ kind: "entity-pin", entityRef: "task/task_dispatch_pinned" }, binding)).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          { kind: "task-transition", taskId: "task_blocked", status: "blocked", reason: "Waiting on another team" },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "relation-relate",
            sourceRef: "task/task_wait",
            targetRef: "task/task_dependency",
            relationType: "depends-on",
            rationale: "Dependency must finish first",
            expectedVersion: 0,
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (await cell.run({ kind: "task-start", taskId: "task_review", executionId: "exe_review" }, binding)).outcome,
      "applied",
    );
    commitTaskDelivery(rootDir, "task_review");
    writeFileSync(
      path.join(rootDir, "harness", createdTasks.get("task_review")!, "closeout.md"),
      `# Closeout\n\n## Summary\n\nAgenda fixture delivery ${git(rootDir, "rev-parse", "fixture-delivery")} is ready.\n\n## Verification\n\nIntegration assertions exercise agenda grouping and review visibility.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nTask lifecycle projections share the review cut.\n`,
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-submit",
            taskId: "task_review",
            executionId: "exe_review",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const shown = await cell.run({ kind: "task-show", taskId: "task_review" }, binding);
    const { executions } = JSON.parse(String(shown.evidence)) as { executions: ExecutionV1[] };
    const reviewFailure = {
      executionId: "exe_review",
      dispatchKey: reviewDispatchKey("task_review", executions[0]!),
      code: "protocol_version_unsupported",
      message: "Node edge-one build aaaa differs from center bbbb; run git pull --ff-only, then build CLI and daemon.",
      failedAt: "2026-11-17T00:00:00.000Z",
    };
    const failureWrite = await cell.run(
      {
        kind: "task-amend",
        taskId: "task_review",
        patches: [{ field: "reviewDispatchFailure", value: JSON.stringify(reviewFailure) }],
      },
      binding,
    );
    assert.equal(failureWrite.outcome, "applied", JSON.stringify(failureWrite));
    const failedAgenda = await cell.read("repo.agenda.read", { limit: 50 });
    const alert = failedAgenda.attentionItems.find(({ ref }) => ref === "task/task_review");
    assert.ok(alert, "full agenda must expose a failed review");
    assert.match(alert.title, /review dispatch failed.*protocol_version_unsupported.*aaaa.*bbbb.*git pull --ff-only/u);
    assert.match(failedAgenda.summary, /review dispatch failed/u);
    const leanAgenda = await cell.read("repo.agenda.read", { attentionOnly: true });
    assert.equal(
      leanAgenda.attentionItems.some(({ title }) => title.includes(reviewFailure.code)),
      false,
      "the lean home query must not compute unused dispatch diagnostics",
    );
    const cleared = await cell.run(
      { kind: "task-amend", taskId: "task_review", patches: [{ field: "reviewDispatchFailure", value: "null" }] },
      binding,
    );
    assert.equal(cleared.outcome, "applied", JSON.stringify(cleared));
    const recoveredAgenda = await cell.read("repo.agenda.read", {});
    assert.equal(
      recoveredAgenda.attentionItems.some(({ title }) => title.includes("protocol_version_unsupported")),
      false,
    );
    // task_wait_adjudicate 提交后停住(submitted),派审与返工两条对照线各自走到位:
    // 一个只等派审,一个走完 forward → changes_requested → return。
    for (const [taskId, executionId] of [
      ["task_wait_adjudicate", "exe_wait_adjudicate"],
      ["task_returned", "exe_returned"],
    ] as const) {
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied");
      commitTaskDelivery(rootDir, taskId);
      writeFileSync(
        path.join(rootDir, "harness", createdTasks.get(taskId)!, "closeout.md"),
        `# Closeout\n\n## Summary\n\nAgenda fixture delivery ${git(rootDir, "rev-parse", "fixture-delivery")} is ready.\n\n## Verification\n\nIntegration assertions exercise agenda grouping and review visibility.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nTask lifecycle projections share the review cut.\n`,
      );
      assert.equal((await cell.run({ kind: "task-submit", taskId, executionId }, binding)).outcome, "applied");
    }
    const reviewerBinding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-agenda-reviewer" },
          executor: { kind: "agent" as const, id: "agenda-reviewer" },
        },
        source: "local" as const,
      },
      "maintainer",
    );
    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "changes_requested",
        reason: "Needs another pass.",
        evidenceChecked: ["agenda"],
        findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, createdTasks.get("task_returned")!, "review-returned");
    const returned = await cell.run(
      {
        kind: "task-review-execution",
        taskId: "task_returned",
        executionId: "exe_returned",
        reviewId: "review-returned",
        fromFile: "review.json",
      },
      reviewerBinding,
    );
    assert.equal(returned.outcome, "applied", JSON.stringify(returned));
    // The changes_requested verdict above already reopened the rework round; nothing manual
    // remains between the verdict and the awaitingRework group.
    await waitForFixturePublication(cell, String(returned.opId), binding);
    const proposed = await cell.run(decisionProposal(), binding);
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));

    const missing = await cell.run({ kind: "entity-pin", entityRef: "task/task_missing" }, binding);
    assert.deepEqual(
      { outcome: missing.outcome, code: missing.code },
      { outcome: "op_rejected", code: "entity_not_found" },
    );

    const agenda = await cell.read("repo.agenda.read", { limit: 50 });
    assert.deepEqual(
      agenda.inFlight.map(({ taskId }) => taskId),
      ["task_active"],
    );
    assert.equal(agenda.inFlight[0]?.pinned, true);
    assert.equal(agenda.inFlight[0]?.leaseExecutionId, "exe_active");
    // 三种 task 状态 + 一条 decision 各落各组、互不重复(submitted→待派审、in_review→评审中、
    // changes_requested→等我修、默认免审的 proposed decision→待裁);task_returned 的返工由
    // changes_requested 评审自动重开(dec_E369B861 CH3)。
    assert.deepEqual(
      agenda.awaitingAdjudication.map(({ taskId }) => taskId),
      ["task_wait_adjudicate"],
    );
    assert.deepEqual(
      agenda.underReview.map(({ taskId }) => taskId),
      ["task_review"],
    );
    assert.deepEqual(
      agenda.awaitingRework.map(({ taskId }) => taskId),
      ["task_returned"],
    );
    assert.equal(agenda.awaitingDecision.length, 1);
    assert.match(agenda.awaitingDecision[0]?.decisionId ?? "", /^dec_/u);
    assert.equal(
      agenda.underReview.some(({ executionId }) => executionId === "exe_wait_adjudicate"),
      false,
    );
    assert.equal(
      agenda.awaitingAdjudication.some(({ executionId }) => executionId === "exe_review"),
      false,
    );
    assert.equal(
      [...agenda.awaitingAdjudication, ...agenda.underReview].some(({ taskId }) => taskId === "task_returned"),
      false,
    );
    assert.equal(
      agenda.waitingOnOthers.some(({ taskId }) => taskId === "task_blocked"),
      true,
    );
    assert.deepEqual(
      agenda.waitingOnOthers
        .find(({ taskId }) => taskId === "task_wait")
        ?.blockingAssessment.blockers.map(({ targetTaskId }) => targetTaskId),
      ["task_dependency"],
    );
    assert.equal(agenda.dispatchable[0]?.taskId, "task_dispatch_pinned");
    assert.equal(agenda.dispatchable[0]?.pinned, true);
    assert.equal(
      agenda.dispatchable.some(({ taskId }) => taskId === "task_wait"),
      false,
    );
    assert.match(
      agenda.summary,
      /待裁 Decision \(1\)[\s\S]*📌 task_active[\s\S]*待派审 \(1\)[\s\S]*task_wait_adjudicate[\s\S]*评审中 \(1\)[\s\S]*task_review[\s\S]*球在别人手里[\s\S]*📌 task_dispatch_pinned/u,
    );
    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "dismissed",
        reason: "Superseded opinion.",
        evidenceChecked: ["agenda"],
        findings: [],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, createdTasks.get("task_review")!, "review-dismissed");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-review-execution",
            taskId: "task_review",
            executionId: "exe_review",
            reviewId: "review-dismissed",
            fromFile: "review.json",
          },
          reviewerBinding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (await cell.read("repo.agenda.read", { limit: 50 })).underReview.some(
        ({ executionId }) => executionId === "exe_review",
      ),
      true,
      "dismissed history must not remove the execution from review work",
    );
    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Current opinion.",
        evidenceChecked: ["agenda"],
        findings: [],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, createdTasks.get("task_review")!, "review-approved");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-review-execution",
            taskId: "task_review",
            executionId: "exe_review",
            reviewId: "review-approved",
            fromFile: "review.json",
          },
          reviewerBinding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (await cell.read("repo.agenda.read", { limit: 50 })).underReview.some(
        ({ executionId }) => executionId === "exe_review",
      ),
      false,
      "an approved current-cut Review resolves review work even when dismissed history remains",
    );
    const contract = JSON.parse(
      readFileSync(path.join(rootDir, "harness/tasks/task_active-active-pinned/task-contract.json"), "utf8"),
    ) as { pinned?: boolean };
    assert.equal(contract.pinned, undefined, "Entity Pin does not rewrite the Task authored document");

    let page: DaemonAgendaResult = await cell.read("repo.agenda.read", { limit: 1 });
    const dispatchable = [...page.dispatchable];
    assert.equal(
      page.dispatchable[0]?.taskId,
      "task_dispatch_pinned",
      "a pinned task must lead the first planned source page",
    );
    while (page.page.nextCursor) {
      page = await cell.read("repo.agenda.read", { limit: 1, cursor: page.page.nextCursor });
      dispatchable.push(...page.dispatchable);
    }
    assert.equal(
      new Set(dispatchable.map(({ taskId }) => taskId)).has("task_dispatch"),
      true,
      "the composite cursor must eventually expose unpinned dispatchable tasks",
    );
  });
});

test("agenda surfaces a changes_requested task in the rework group and nowhere else", async () => {
  await withCell("agenda-rework", async (cell, rootDir) => {
    const created = await cell.run(
      { kind: "task-create", taskId: "task_rework", title: "Returned for rework" },
      binding,
    );
    assert.equal(created.outcome, "applied");
    await waitForFixturePublication(cell, created.opId, binding);
    const packagePath = String((created as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
    );
    assert.equal(
      (await cell.run({ kind: "task-start", taskId: "task_rework", executionId: "exe_rework" }, binding)).outcome,
      "applied",
    );
    commitTaskDelivery(rootDir, "task_rework");
    writeFileSync(
      path.join(rootDir, "harness", packagePath, "closeout.md"),
      `# Closeout\n\n## Summary\n\nRework fixture delivery ${git(rootDir, "rev-parse", "fixture-delivery")} is ready.\n\n## Verification\n\nIntegration assertions exercise agenda rework grouping.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nTask lifecycle projections share the review cut.\n`,
    );
    assert.equal(
      (await cell.run({ kind: "task-submit", taskId: "task_rework", executionId: "exe_rework" }, binding)).outcome,
      "applied",
    );

    const reviewerBinding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-agenda-reviewer" },
          executor: { kind: "agent" as const, id: "agenda-reviewer" },
        },
        source: "local" as const,
      },
      "maintainer",
    );
    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "changes_requested",
        reason: "Needs another pass.",
        evidenceChecked: ["agenda"],
        findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, packagePath, "review-rework");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-review-execution",
            taskId: "task_rework",
            executionId: "exe_rework",
            reviewId: "review-rework",
            fromFile: "review.json",
          },
          reviewerBinding,
        )
      ).outcome,
      "applied",
    );
    // The changes_requested verdict above reopened the rework round automatically.
    const returnedSnapshot = JSON.parse(
      String((await cell.run({ kind: "task-show", taskId: "task_rework" }, binding)).evidence),
    ) as {
      readonly task: { readonly status: string };
      readonly executions: readonly { readonly state: string }[];
    };
    assert.equal(returnedSnapshot.task.status, "active");
    assert.equal(returnedSnapshot.executions.at(-1)?.state, "changes_requested");

    const agenda = await cell.read("repo.agenda.read", { limit: 50 });
    // The returned task sits in exactly one group — the one this change adds.
    assert.deepEqual(
      (agenda.awaitingRework ?? []).map(({ taskId }) => taskId),
      ["task_rework"],
    );
    for (const group of [agenda.inFlight, agenda.waitingOnOthers, agenda.dispatchable])
      assert.equal(
        group.some(({ taskId }) => taskId === "task_rework"),
        false,
      );
    assert.equal(
      [...agenda.awaitingAdjudication, ...agenda.underReview].some(({ taskId }) => taskId === "task_rework"),
      false,
    );
    assert.match(agenda.summary, /等我修 \(1\) — status=active 且最新 execution=changes_requested[\s\S]*task_rework/u);

    // Starting a fresh execution moves it back to the in-flight line.
    assert.equal(
      (await cell.run({ kind: "task-start", taskId: "task_rework", executionId: "exe_rework_2" }, binding)).outcome,
      "applied",
    );
    const restarted = await cell.read("repo.agenda.read", { limit: 50 });
    assert.equal(
      (restarted.awaitingRework ?? []).some(({ taskId }) => taskId === "task_rework"),
      false,
    );
    assert.equal(
      restarted.inFlight.some(({ taskId }) => taskId === "task_rework"),
      true,
    );
  });
});

test("agenda excludes archived rework tasks without consuming a page", async () => {
  await withCell("agenda-archived-rework", async (cell, rootDir) => {
    const reviewerBinding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-agenda-reviewer" },
          executor: { kind: "agent" as const, id: "agenda-reviewer" },
        },
        source: "local" as const,
      },
      "maintainer",
    );
    const createChangesRequestedTask = async (taskId: string) => {
      const created = await cell.run({ kind: "task-create", taskId, title: taskId }, binding);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: `exe_${taskId}` }, binding)).outcome,
        "applied",
      );
      commitTaskDelivery(rootDir, taskId);
      writeFileSync(
        path.join(rootDir, "harness", packagePath, "closeout.md"),
        `# Closeout\n\n## Summary\n\nAgenda fixture delivery ${git(rootDir, "rev-parse", "fixture-delivery")} is ready.\n\n## Verification\n\nIntegration assertions exercise agenda grouping.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nTask lifecycle projections share the review cut.\n`,
      );
      assert.equal(
        (await cell.run({ kind: "task-submit", taskId, executionId: `exe_${taskId}` }, binding)).outcome,
        "applied",
      );

      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "Needs another pass.",
          evidenceChecked: ["agenda"],
          findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
          resolutions: [],
        }),
      );
      writeReviewReport(rootDir, packagePath, `review_${taskId}`);
      assert.equal(
        (
          await cell.run(
            {
              kind: "task-review-execution",
              taskId,
              executionId: `exe_${taskId}`,
              reviewId: `review_${taskId}`,
              fromFile: "review.json",
            },
            reviewerBinding,
          )
        ).outcome,
        "applied",
      );
      // The changes_requested verdict above reopened the rework round automatically.
    };

    await createChangesRequestedTask("task_000_archived_rework");
    await createChangesRequestedTask("task_zzz_active_rework");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-archive",
            taskId: "task_000_archived_rework",
            reason: "Replacement task owns the remaining work.",
          },
          binding,
        )
      ).outcome,
      "applied",
    );

    const agenda = await cell.read("repo.agenda.read", { limit: 1 });
    assert.deepEqual(
      (agenda.awaitingRework ?? []).map(({ taskId }) => taskId),
      ["task_zzz_active_rework"],
      "an archived row must not consume the source page before active rework",
    );
    for (const group of [agenda.inFlight, agenda.waitingOnOthers, agenda.dispatchable])
      assert.equal(
        group.some(({ taskId }) => taskId === "task_000_archived_rework"),
        false,
      );
    assert.equal(
      [...agenda.awaitingAdjudication, ...agenda.underReview].some(
        ({ taskId }) => taskId === "task_000_archived_rework",
      ),
      false,
    );
    assert.match(agenda.summary, /等我修 \(1\)[\s\S]*task_zzz_active_rework/u);
    assert.doesNotMatch(agenda.summary, /task_000_archived_rework/u);
  });
});

test("agenda projects an all-blocked ledger only into the waiting group", async () => {
  await withCell("agenda-all-blocked", async (cell) => {
    for (const taskId of ["task_blocked_a", "task_blocked_b"] as const) {
      await cell.run({ kind: "task-create", taskId, title: taskId }, binding);
      await cell.run({ kind: "task-transition", taskId, status: "blocked", reason: "External wait" }, binding);
    }
    const agenda = await cell.read("repo.agenda.read");
    assert.deepEqual(
      agenda.waitingOnOthers.map(({ taskId }) => taskId),
      ["task_blocked_a", "task_blocked_b"],
    );
    assert.deepEqual(
      {
        inFlight: agenda.inFlight,
        awaitingRework: agenda.awaitingRework,
        awaitingAdjudication: agenda.awaitingAdjudication,
        underReview: agenda.underReview,
        awaitingDecision: agenda.awaitingDecision,
        dispatchable: agenda.dispatchable,
      },
      {
        inFlight: [],
        awaitingRework: [],
        awaitingAdjudication: [],
        underReview: [],
        awaitingDecision: [],
        dispatchable: [],
      },
    );
  });
});

test("task pin and unpin route through entity pin events and update agenda order", async () => {
  await withCell("agenda-pin-command", async (cell, rootDir) => {
    for (const taskId of ["task_a", "task_z"] as const)
      assert.equal((await cell.run({ kind: "task-create", taskId, title: taskId }, binding)).outcome, "applied");
    const runCli = (argv: readonly string[]) => {
      const parsed = parseThinCommand(argv);
      assert.equal(parsed.ok, true, argv.join(" "));
      if (!parsed.ok) throw new Error(parsed.nextAction);
      return cell.run(parsed.command.action as Parameters<typeof cell.run>[0], binding);
    };
    const eventFor = async (opId: string) => {
        await cell.settlePendingMaterialization("agenda event assertion");
        return makeTaskEventReader({ repoId: "agenda-pin-command", rootDir }).readEvent(opId);
      },
      pin = await runCli(["task", "pin", "task_z"]);
    assert.equal(pin.outcome, "applied", JSON.stringify(pin));
    const pinEvent = await eventFor(pin.opId);
    assert.equal(pinEvent?.schema, "entity-pin-event/v1");
    assert.equal(pinEvent?.type, "entity_pinned");
    assert.deepEqual(
      (await cell.read("repo.agenda.read")).dispatchable.map(({ taskId }) => taskId),
      ["task_z", "task_a"],
    );

    const unpin = await runCli(["task", "unpin", "task_z"]);
    assert.equal(unpin.outcome, "applied", JSON.stringify(unpin));
    assert.equal((await eventFor(unpin.opId))?.type, "entity_unpinned");
    const shown = await runCli(["task", "show", "task_z"]);
    assert.match(String(shown.evidence), /"pinned":false/u);
    assert.deepEqual(
      (await cell.read("repo.agenda.read")).dispatchable.map(({ taskId }) => taskId),
      ["task_a", "task_z"],
    );

    const amend = await runCli(["task", "amend", "task_z", "--set", "pinned:true"]);
    assert.equal(amend.outcome, "op_rejected", JSON.stringify(amend));
    assert.equal((await runCli(["task", "pin", "task_z"])).outcome, "applied");
    assert.equal((await cell.run({ kind: "projection-rebuild" }, binding)).outcome, "applied");
    assert.equal(
      (await cell.read("repo.agenda.read")).pinnedEntities.some(({ ref }) => ref === "task/task_z"),
      true,
    );
  });
});

test("task show resolves unique short-id prefixes and lists ambiguous candidates", async () => {
  await withCell("agenda-short-id", async (cell) => {
    for (const taskId of ["task_short_alpha", "task_short_amber", "task_other"]) {
      const created = await cell.run({ kind: "task-create", taskId, title: "Short id fixture" }, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
    }
    // A unique prefix resolves (git-style); the receipt carries the resolved task.
    const resolved = await cell.run({ kind: "task-show", taskId: "task_short_al" }, binding);
    assert.equal(
      (JSON.parse(String(resolved.evidence)) as { readonly task: { readonly taskId: string } }).task.taskId,
      "task_short_alpha",
    );
    // An ambiguous prefix lists the candidates instead of guessing.
    const ambiguous = (await cell.run({ kind: "task-show", taskId: "task_short" }, binding)) as Record<string, unknown>;
    assert.equal(ambiguous.outcome, "op_rejected");
    assert.equal(ambiguous.code, "task_ambiguous_id");
    assert.match(String(ambiguous.rejectionExplanation), /task_short_alpha/u);
    assert.match(String(ambiguous.rejectionExplanation), /task_short_amber/u);
    // A non-matching id keeps the plain not-found answer.
    const missing = (await cell.run({ kind: "task-show", taskId: "task_nonexistent" }, binding)) as Record<
      string,
      unknown
    >;
    assert.equal(missing.outcome, "op_rejected");
    assert.equal(missing.code, "task_not_found");
  });
});

test("entity pins cover task, decision, and schedule with bounded rendering and ordered idempotency", async () => {
  await withCell(
    "agenda-entity-pins",
    async (cell) => {
      const settingsBinding = withPolicyGroup(
          {
            actor: { principal: { personId: "person-agenda" }, executor: null },
            source: "local" as const,
          },
          "admin",
        ),
        runCli = (argv: readonly string[]) => {
          const parsed = parseThinCommand(argv);
          assert.equal(parsed.ok, true, argv.join(" "));
          if (!parsed.ok) throw new Error(parsed.nextAction);
          return cell.run(parsed.command.action as Parameters<typeof cell.run>[0], settingsBinding);
        },
        updated = await runCli([
          "settings",
          "update",
          "--agenda-pin-limit",
          "3",
          "--idempotency-key",
          "agenda-pin-limit",
        ]);
      assert.equal(updated.outcome, "applied", JSON.stringify(updated));
      const projected = await runCli(["settings", "read"]);
      assert.equal((projected.settings as { readonly agenda: { readonly pinLimit: number } }).agenda.pinLimit, 3);
      const task = await cell.run({ kind: "task-create", taskId: "task_pin", title: "Pinned task" }, binding);
      assert.equal(task.outcome, "applied");
      assert.deepEqual(
        task.guidance?.find(({ kind }) => kind === "pin-agenda"),
        {
          kind: "pin-agenda",
          args: { entityKind: "task", entityId: "task_pin" },
          when: { dryRun: false },
        },
      );
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task_capacity", title: "Capacity task" }, binding)).outcome,
        "applied",
      );
      const decision = (await cell.run(decisionProposal(), binding)) as Record<string, unknown>;
      assert.equal(decision.outcome, "applied", JSON.stringify(decision));
      const decisionId = String((JSON.parse(String(decision.evidence)) as { decisionId: string }).decisionId);
      assert.deepEqual(
        (decision.guidance as { kind: string; args: unknown }[]).find(({ kind }) => kind === "pin-agenda"),
        { kind: "pin-agenda", args: { entityKind: "decision", entityId: decisionId } },
      );
      assert.equal(
        (
          await cell.run(
            {
              kind: "schedule-create",
              scheduleId: "nightly-reckoning",
              name: "Nightly reckoning",
              mode: "detect",
              everyMs: 300_000,
              agentId: "probe-agent",
              mission: "Run nightly reckoning.",
              idempotencyKey: "agenda-pin:schedule",
            },
            binding,
          )
        ).outcome,
        "applied",
      );
      let capacityGuidance: unknown;
      for (const entityRef of ["task/task_pin", `decision/${decisionId}`, "schedule/nightly-reckoning"]) {
        const receipt = await cell.run({ kind: "entity-pin", entityRef }, binding);
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        capacityGuidance = receipt.guidance;
      }
      assert.deepEqual(capacityGuidance, [{ kind: "pin-agenda", args: { used: 3, limit: 3 } }]);
      const atCapacity = await cell.run({ kind: "entity-pin", entityRef: "task/task_capacity" }, binding);
      assert.deepEqual(
        { outcome: atCapacity.outcome, code: atCapacity.code },
        { outcome: "op_rejected", code: "pin_capacity_exceeded" },
      );
      assert.match(String(atCapacity.rejectionExplanation), /3\/3.*unpin/u);
      assert.equal((await cell.run({ kind: "entity-pin", entityRef: "task/task_pin" }, binding)).outcome, "no_changes");
      const agenda = await cell.read("repo.agenda.read");
      assert.deepEqual(
        new Set(agenda.pinnedEntities.map(({ ref }) => ref)),
        new Set(["task/task_pin", `decision/${decisionId}`, "schedule/nightly-reckoning"]),
      );
      for (const label of ["Task", "Decision", "Schedule"])
        assert.match(agenda.summary, new RegExp(`📌 \\[${label}\\]`, "u"));
      const rejected = await cell.run(
        { kind: "decision-reject", decisionId, reason: "The proposed outcome is no longer needed." },
        withPolicyGroup(
          { actor: { principal: { personId: "person-independent" }, executor: null }, source: "local" },
          "maintainer",
        ),
      );
      assert.equal(rejected.outcome, "applied", JSON.stringify(rejected));
      assert.equal(
        (await cell.read("repo.agenda.read")).pinnedEntities.some(({ ref }) => ref === `decision/${decisionId}`),
        false,
      );
      assert.equal(
        (await cell.run({ kind: "entity-pin", entityRef: "task/task_capacity" }, binding)).outcome,
        "applied",
      );
      const deleted = await cell.run(
        {
          kind: "schedule-delete",
          scheduleId: "nightly-reckoning",
          reason: "The replacement schedule owns this work.",
          idempotencyKey: "agenda-pin:schedule-delete",
        },
        binding,
      );
      assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
      assert.equal(
        (await cell.read("repo.agenda.read")).pinnedEntities.some(({ ref }) => ref === "schedule/nightly-reckoning"),
        false,
      );
    },
    (rootDir) => {
      const settingsPath = path.join(rootDir, "harness/harness.yaml");
      mkdirSync(path.dirname(settingsPath), { recursive: true });
      writeFileSync(
        settingsPath,
        "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n" + "settings:\n",
      );
    },
  );
});

test("agenda pin listing follows the requested limit", async () => {
  await withCell("agenda-pin-list-limit", async (cell) => {
    for (let index = 0; index < 12; index += 1) {
      const taskId = `task_pin_${String(index).padStart(2, "0")}`;
      assert.equal((await cell.run({ kind: "task-create", taskId, title: taskId }, binding)).outcome, "applied");
      assert.equal((await cell.run({ kind: "entity-pin", entityRef: `task/${taskId}` }, binding)).outcome, "applied");
    }
    const complete = await cell.read("repo.agenda.read", { limit: 12 });
    assert.equal(complete.pinnedEntities.length, 12);
    assert.equal(complete.pinnedEntityOverflow, 0);
    const bounded = await cell.read("repo.agenda.read", { limit: 10 });
    assert.equal(bounded.pinnedEntities.length, 10);
    assert.equal(bounded.pinnedEntityOverflow, 2);
  });
});

test("terminal task transitions clear pins without changing unpinned task outcomes", async () => {
  await withCell("agenda-terminal-pin", async (cell) => {
    for (const taskId of ["task_pinned", "task_plain"] as const)
      assert.equal((await cell.run({ kind: "task-create", taskId, title: taskId }, binding)).outcome, "applied");
    assert.equal((await cell.run({ kind: "entity-pin", entityRef: "task/task_pinned" }, binding)).outcome, "applied");

    const cancel = (taskId: "task_pinned" | "task_plain") =>
      cell.run(
        { kind: "task-transition", taskId, status: "cancelled", reason: "Terminal pin fixture", force: true },
        binding,
      );
    const pinned = await cancel("task_pinned"),
      plain = await cancel("task_plain");
    assert.equal(pinned.outcome, "applied", JSON.stringify(pinned));
    assert.equal(plain.outcome, "applied", JSON.stringify(plain));
    assert.deepEqual(
      (await cell.read("repo.tasks.list")).rows
        .map(({ taskId, snapshot }) => ({ taskId, status: snapshot.task?.status, pinned: snapshot.task?.pinned }))
        .sort((left, right) => left.taskId.localeCompare(right.taskId)),
      [
        { taskId: "task_pinned", status: "cancelled", pinned: false },
        { taskId: "task_plain", status: "cancelled", pinned: false },
      ],
    );
  });
});

test("an awaits relation lists in the reader's agenda, holds its task, and retires with the answer", async () => {
  await withCell("agenda-awaits", async (cell, rootDir) => {
    const created = await cell.run({ kind: "task-create", taskId: "task_held", title: "Held for acceptance" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    const ask = {
        kind: "relation-relate",
        sourceRef: "task/task_held",
        targetRef: "person/person-agenda",
        relationType: "awaits",
        expectedVersion: 0,
      },
      rejected = await cell.run({ ...ask, rationale: "请亲自上手验收" }, binding);
    assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
    assert.equal((rejected as Record<string, unknown>).code, "relation_awaits_request_invalid");
    const related = await cell.run({ ...ask, rationale: "acceptance: 请亲自上手验收总览页" }, binding);
    assert.equal(related.outcome, "applied", JSON.stringify(related));
    const proposed = (await cell.run(decisionProposal(), binding)) as Record<string, unknown>;
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = String((JSON.parse(String(proposed.evidence)) as { decisionId: string }).decisionId),
      decisionAsk = await cell.run(
        { ...ask, sourceRef: `decision/${decisionId}`, rationale: "consent: 这条决策你同意吗?" },
        binding,
      );
    assert.equal(decisionAsk.outcome, "applied", JSON.stringify(decisionAsk));
    assert.match(
      readFileSync(path.join(rootDir, "harness", "decisions", `decision-${decisionId}`, "decision.md"), "utf8"),
      /"target":"person\/person-agenda","type":"awaits"/u,
    );

    const held = await cell.read("repo.agenda.read", { limit: 50 }, binding),
      row = held.awaitingYou.find(({ sourceRef }) => sourceRef === "task/task_held");
    assert.deepEqual(
      held.awaitingYou
        .filter(({ sourceRef }) => sourceRef.startsWith("decision/"))
        .map(({ sourceRef, status, askKind }) => ({ sourceRef, status, askKind })),
      [{ sourceRef: `decision/${decisionId}`, status: "proposed", askKind: "consent" }],
    );
    assert.deepEqual(
      held.awaitingYou
        .filter(({ sourceRef }) => sourceRef.startsWith("task/"))
        .map(({ sourceRef, title, status, personId, askKind, question }) => ({
          sourceRef,
          title,
          status,
          personId,
          askKind,
          question,
        })),
      [
        {
          sourceRef: "task/task_held",
          title: "Held for acceptance",
          status: "planned",
          personId: "person-agenda",
          askKind: "acceptance",
          question: "请亲自上手验收总览页",
        },
      ],
    );
    assert.equal(
      held.dispatchable.some(({ taskId }) => taskId === "task_held"),
      false,
    );
    assert.deepEqual(held.waitingOnOthers.find(({ taskId }) => taskId === "task_held")?.blockingAssessment.blockers, [
      {
        relationId: row!.relationId,
        kind: "awaits",
        sourceTaskId: "task_held",
        personId: "person-agenda",
        askKind: "acceptance",
        question: "请亲自上手验收总览页",
      },
    ]);
    assert.match(held.summary, new RegExp(`等你处理 \\(2\\)[\\s\\S]*ha relation unrelate ${row!.relationId} `, "u"));
    // 别人的读者看不到这条请求。
    const other = await cell.read(
      "repo.agenda.read",
      { limit: 50 },
      withPolicyGroup({ actor: { principal: { personId: "person-other" }, executor: null }, source: "local" }, "admin"),
    );
    assert.deepEqual(other.awaitingYou, []);

    const answered = await cell.run(
      {
        kind: "relation-unrelate",
        relationId: row!.relationId,
        reason: "已上手验收,通过",
        expectedVersion: row!.relationRevision,
      },
      binding,
    );
    assert.equal(answered.outcome, "applied", JSON.stringify(answered));
    const released = await cell.read("repo.agenda.read", { limit: 50 }, binding);
    assert.deepEqual(
      released.awaitingYou.map(({ sourceRef }) => sourceRef),
      [`decision/${decisionId}`],
    );
    assert.equal(
      released.dispatchable.some(({ taskId }) => taskId === "task_held"),
      true,
    );
    const retired = makeTaskEventReader({ repoId: "agenda-awaits", rootDir })
      .read()
      .events.find((event) => event.schema === "relation-event/v1" && event.type === "relation_retired");
    assert.equal((retired?.payload as { reason?: string } | undefined)?.reason, "已上手验收,通过");
  });
});

test("an answered awaits lists for the source owner until the source is written again", async () => {
  await withCell("agenda-answered", async (cell) => {
    const created = await cell.run({ kind: "task-create", taskId: "task_asked", title: "Asked task" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    const proposed = (await cell.run(decisionProposal(), binding)) as Record<string, unknown>;
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = String((JSON.parse(String(proposed.evidence)) as { decisionId: string }).decisionId),
      ask = { kind: "relation-relate", targetRef: "person/person-agenda", relationType: "awaits", expectedVersion: 0 };
    for (const [sourceRef, rationale] of [
      ["task/task_asked", "reopen: 要不要重开?"],
      [`decision/${decisionId}`, "consent: 你同意吗?"],
    ] as const) {
      const related = await cell.run({ ...ask, sourceRef, rationale }, binding);
      assert.equal(related.outcome, "applied", JSON.stringify(related));
    }
    const asked = await cell.read("repo.agenda.read", { limit: 50 }, binding);
    assert.deepEqual(asked.answeredForYou, [], "an unanswered ask is not a follow-up yet");
    assert.deepEqual(
      asked.awaitingYou.map(({ askedBy }) => askedBy),
      ["codex-sol", "codex-sol"],
    );
    const answerer = withPolicyGroup(
      { actor: { principal: { personId: "person-agenda" }, executor: null }, source: "local" as const },
      "admin",
    );
    for (const row of asked.awaitingYou) {
      const answered = await cell.run(
        {
          kind: "relation-unrelate",
          relationId: row.relationId,
          reason: row.askKind === "reopen" ? "重开:入口按钮还是错的" : "同意",
          expectedVersion: row.relationRevision,
        },
        answerer,
      );
      assert.equal(answered.outcome === "applied" || answered.outcome === "pending", true, JSON.stringify(answered));
    }

    const followUp = await cell.read("repo.agenda.read", { limit: 50 }, binding);
    assert.deepEqual(followUp.awaitingYou, []);
    assert.deepEqual(
      followUp.answeredForYou
        .map(({ sourceRef, status, personId, askKind, question, answer, answeredBy }) => ({
          sourceRef,
          status,
          personId,
          askKind,
          question,
          answer,
          answeredBy,
        }))
        .sort((left, right) => left.sourceRef.localeCompare(right.sourceRef)),
      [
        {
          sourceRef: `decision/${decisionId}`,
          status: "proposed",
          personId: "person-agenda",
          askKind: "consent",
          question: "你同意吗?",
          answer: "同意",
          answeredBy: "person-agenda",
        },
        {
          sourceRef: "task/task_asked",
          status: "planned",
          personId: "person-agenda",
          askKind: "reopen",
          question: "要不要重开?",
          answer: "重开:入口按钮还是错的",
          answeredBy: "person-agenda",
        },
      ],
    );
    assert.match(followUp.summary, /已答复，待你跟进 \(2\)[\s\S]*ha task show task_asked/u);
    // 只对提问方(源实体归属人)可见。
    const other = await cell.read(
      "repo.agenda.read",
      { limit: 50 },
      withPolicyGroup({ actor: { principal: { personId: "person-other" }, executor: null }, source: "local" }, "admin"),
    );
    assert.deepEqual(other.answeredForYou, []);

    // 退出条件:答复之后源实体上有任何写入(这里是改标题与延后裁决)即出列。
    const amended = await cell.run(
      { kind: "task-amend", taskId: "task_asked", patches: [{ field: "title", value: "Asked task, reopened" }] },
      binding,
    );
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));
    const afterTask = await cell.read("repo.agenda.read", { limit: 50 }, binding);
    assert.deepEqual(
      afterTask.answeredForYou.map(({ sourceRef }) => sourceRef),
      [`decision/${decisionId}`],
    );
    const deferred = await cell.run({ kind: "decision-defer", decisionId, reason: "按答复再等一轮" }, answerer);
    assert.equal(deferred.outcome === "applied" || deferred.outcome === "pending", true, JSON.stringify(deferred));
    assert.deepEqual((await cell.read("repo.agenda.read", { limit: 50 }, binding)).answeredForYou, []);
  });
});

test("an answered awaits is asked again by relating the same endpoints at its retired revision", async () => {
  await withCell("agenda-reask", async (cell, rootDir) => {
    const created = await cell.run({ kind: "task-create", taskId: "task_reasked", title: "Reasked task" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    const ask = {
        kind: "relation-relate",
        sourceRef: "task/task_reasked",
        targetRef: "person/person-agenda",
        relationType: "awaits",
      },
      answerer = withPolicyGroup(
        { actor: { principal: { personId: "person-agenda" }, executor: null }, source: "local" as const },
        "admin",
      ),
      first = await cell.run({ ...ask, rationale: "acceptance: 第一轮验收", expectedVersion: 0 }, binding);
    assert.equal(first.outcome, "applied", JSON.stringify(first));

    // active 的同 id 关系换了 facets 仍被拒,报错写明先答复(retire)再按其 revision 重新发起。
    const drifted = await cell.run({ ...ask, rationale: "question: 换个问法", expectedVersion: 0 }, binding);
    assert.equal(drifted.outcome, "op_rejected", JSON.stringify(drifted));
    assert.equal(drifted.code, "revision_conflict");
    assert.match(String(drifted.rejectionExplanation), /is still active with different projected facets/u);
    assert.match(String(drifted.rejectionExplanation), /ha relation unrelate rel_[0-9a-f]{16} /u);

    const [asked] = (await cell.read("repo.agenda.read", { limit: 50 }, binding)).awaitingYou,
      answered = await cell.run(
        {
          kind: "relation-unrelate",
          relationId: asked!.relationId,
          reason: "第一轮不通过",
          expectedVersion: asked!.relationRevision,
        },
        answerer,
      );
    assert.equal(answered.outcome, "applied", JSON.stringify(answered));
    const followUp = await cell.read("repo.agenda.read", { limit: 50 }, binding);
    assert.deepEqual(
      followUp.answeredForYou.map(({ question, answer }) => ({ question, answer })),
      [{ question: "第一轮验收", answer: "第一轮不通过" }],
    );
    assert.match(
      followUp.summary,
      /再次提问: ha relation relate --source-ref task\/task_reasked --target-ref person\/person-agenda --type awaits/u,
    );

    // 同一对端点第二次提问:不带当前 revision 被拒且报错给出 revision,带上即重新激活同一条边。
    const stale = await cell.run({ ...ask, rationale: "acceptance: 第二轮验收", expectedVersion: 0 }, binding);
    assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
    assert.equal(stale.code, "revision_conflict");
    assert.match(
      String(stale.rejectionExplanation),
      new RegExp(`was retired at revision ${answered.revision}; .*--expected-version ${answered.revision}`, "u"),
    );
    const second = await cell.run(
      { ...ask, rationale: "acceptance: 第二轮验收", expectedVersion: answered.revision },
      binding,
    );
    assert.equal(second.outcome, "applied", JSON.stringify(second));
    assert.equal(second.relationId, asked!.relationId, "relation identity stays derived from its endpoints");

    const reasked = await cell.read("repo.agenda.read", { limit: 50 }, binding);
    assert.deepEqual(reasked.answeredForYou, [], "the earlier answer leaves once the edge is asked again");
    assert.deepEqual(
      reasked.awaitingYou.map(({ relationId, relationRevision, askKind, question }) => ({
        relationId,
        relationRevision,
        askKind,
        question,
      })),
      [
        {
          relationId: asked!.relationId,
          relationRevision: second.revision,
          askKind: "acceptance",
          question: "第二轮验收",
        },
      ],
    );
    assert.equal(
      reasked.dispatchable.some(({ taskId }) => taskId === "task_reasked"),
      false,
      "the reactivated ask holds its task again",
    );

    const answeredAgain = await cell.run(
      {
        kind: "relation-unrelate",
        relationId: asked!.relationId,
        reason: "第二轮通过",
        expectedVersion: second.revision,
      },
      answerer,
    );
    assert.equal(answeredAgain.outcome, "applied", JSON.stringify(answeredAgain));
    assert.deepEqual(
      (await cell.read("repo.agenda.read", { limit: 50 }, binding)).answeredForYou.map(({ question, answer }) => ({
        question,
        answer,
      })),
      [{ question: "第二轮验收", answer: "第二轮通过" }],
    );
    assert.deepEqual(
      makeTaskEventReader({ repoId: "agenda-reask", rootDir })
        .read()
        .events.filter((event) => event.schema === "relation-event/v1")
        .map(({ type }) => type),
      ["relation_created", "relation_retired", "relation_created", "relation_retired"],
      "every ask and answer stays in history",
    );
  });
});

test("terminal-source awaits leave both agenda queues while open sources stay listed", async () => {
  await withCell("agenda-terminal-source", async (cell) => {
    const answerer = withPolicyGroup(
      { actor: { principal: { personId: "person-agenda" }, executor: null }, source: "local" as const },
      "admin",
    );
    for (const taskId of ["task_open_src", "task_cancelled_src"] as const) {
      const created = await cell.run({ kind: "task-create", taskId, title: taskId }, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
    }
    // 两份提案内容必须不同,否则第二次 propose 撞同一 action digest 被幂等去重。
    const keep = await cell.run(decisionProposal(), binding),
      accept = await cell.run(
        {
          ...decisionProposal(),
          body: "# Agenda terminal exit\n\n## 背景\n\nThe accepted proposal needs a distinct digest.\n\n## 权衡\n\nVary the proposal body.\n\n## 结论\n\nVary it.\n",
          jsonInput: JSON.stringify({
            ...JSON.parse(decisionProposal().jsonInput),
            title: "Choose agenda terminal exit",
            question: "Should the accepted proposal leave the follow-up queue?",
          }),
        },
        binding,
      );
    assert.equal(keep.outcome, "applied", JSON.stringify(keep));
    assert.equal(accept.outcome, "applied", JSON.stringify(accept));
    const keepDecisionId = (JSON.parse(String(keep.evidence)) as { decisionId: string }).decisionId,
      acceptedDecisionId = (JSON.parse(String(accept.evidence)) as { decisionId: string }).decisionId,
      ask = async (sourceRef: string, rationale: string) => {
        const related = await cell.run(
          {
            kind: "relation-relate",
            sourceRef,
            targetRef: "person/person-agenda",
            relationType: "awaits",
            rationale,
            expectedVersion: 0,
          },
          binding,
        );
        assert.equal(related.outcome, "applied", JSON.stringify(related));
        const evidence = JSON.parse(String(related.evidence)) as { relationId: string };
        return { relationId: evidence.relationId, revision: (related as { revision: number }).revision };
      },
      openAsk = await ask("task/task_open_src", "acceptance: 开放任务的验收"),
      cancelledAsk = await ask("task/task_cancelled_src", "acceptance: 将被取消的任务的验收"),
      keepAsk = await ask(`decision/${keepDecisionId}`, "consent: 待裁决策你同意吗?"),
      acceptedAsk = await ask(`decision/${acceptedDecisionId}`, "consent: 将被采纳的决策你同意吗?");

    // 两个源实体进入终态:task cancelled 由终态转换本身收掉自己发起的 awaits 边;
    // decision accepted(in_effect)不在写侧收口范围,边保持 active,由议程读侧终态过滤收口。
    const cancelled = await cell.run(
      {
        kind: "task-transition",
        taskId: "task_cancelled_src",
        status: "cancelled",
        reason: "Terminal source fixture",
        force: true,
      },
      binding,
    );
    assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));
    const cancelledEdge = JSON.parse(
      String(
        (await cell.run({ kind: "relation-list", source: "task/task_cancelled_src", relationType: "awaits" }, binding))
          .evidence,
      ),
    ).rows as { readonly state: string }[];
    assert.deepEqual(
      cancelledEdge.map(({ state }) => state),
      ["retired"],
      "the cancelled source's awaits edge retires with the transition",
    );
    assert.equal(
      (cancelledEdge[0] as { readonly relationId?: string } | undefined)?.relationId,
      cancelledAsk.relationId,
    );
    const accepted = await cell.run(
      {
        kind: "decision-accept",
        decisionId: acceptedDecisionId,
        rationale: "The proposal owner accepted the outcome.",
        judgmentOnlyRationale: "Direct human judgment needs no separate consent record.",
      },
      answerer,
    );
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));

    // 终态源的提问不再等读者处理;开放源(planned task、proposed decision)照常。
    const held = await cell.read("repo.agenda.read", { limit: 50 }, binding);
    assert.deepEqual(
      held.awaitingYou.map(({ sourceRef }) => sourceRef),
      ["task/task_open_src", `decision/${keepDecisionId}`],
    );

    // 答复其余三条边:cancelled 源的边已随转换退役,不再需要(也不允许)人工答复。
    for (const { relationId, revision } of [openAsk, keepAsk, acceptedAsk]) {
      const answered = await cell.run(
        { kind: "relation-unrelate", relationId, reason: "已答复", expectedVersion: revision },
        answerer,
      );
      assert.equal(answered.outcome, "applied", JSON.stringify(answered));
    }
    const followUp = await cell.read("repo.agenda.read", { limit: 50 }, binding);
    assert.deepEqual(followUp.awaitingYou, []);
    assert.deepEqual(
      followUp.answeredForYou.map(({ sourceRef }) => sourceRef),
      ["task/task_open_src", `decision/${keepDecisionId}`],
    );
    assert.match(followUp.summary, /已答复，待你跟进 \(2\)/u);
  });
});

async function withCell(
  name: string,
  run: (cell: Awaited<ReturnType<typeof openRepoCell>>, rootDir: string) => Promise<void>,
  prepare?: (rootDir: string) => void,
): Promise<void> {
  const rootDir = mkdtempSync(path.join(tmpdir(), `${name}-`));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    prepare?.(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId(name),
      rootDir: canonicalRoot(rootDir),
      ownerId: name,
      now: () => "2026-08-21T12:00:00.000Z",
    });
    await run(cell, rootDir);
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
}
async function setTaskExecutionSurface(
  rootDir: string,
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  packagePath: string,
  writePath: string,
): Promise<void> {
  const logicalPackagePath = packagePath.replace(/^harness\//u, ""),
    authoredPath = path.join(rootDir, "harness", logicalPackagePath, "task_plan.md"),
    plan = readFileSync(authoredPath, "utf8"),
    defaultSurface = "## Execution Surface\n\nKeep every write inside the fixture repository and its task package.";
  assert.ok(plan.includes(defaultSurface), "fixture plan must retain its Execution Surface section");
  writeFileSync(authoredPath, plan.replace(defaultSurface, "## Execution Surface\n\n" + writePath));
  const submitted = await cell.run({ kind: "doc-submit", paths: [logicalPackagePath + "/task_plan.md"] }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
}
function decisionProposal() {
  return {
    kind: "decision-propose",
    body: "# Agenda behavior\n\n## 背景\n\nProposals need review visibility.\n\n## 权衡\n\nCompare projection with hiding proposals.\n\n## 结论\n\nProject the proposal.\n",
    jsonInput: JSON.stringify({
      title: "Choose agenda behavior",
      question: "Should this proposal appear in the agenda?",
      riskTier: "medium",
      urgency: "high",
      vertical: "default",
      preset: "default",
      decisionClass: "ordinary",
      appliesTo: { modules: ["daemon"], productLines: [] },
      chosen: [{ id: "CH1", text: "Project it" }],
      rejected: [{ id: "RJ1", text: "Hide it", whyNot: "It needs review" }],
      claims: [],
      fulfillments: [],
    }),
  } as const;
}
function initRepo(rootDir: string): void {
  git(rootDir, "init", "-q");
  git(rootDir, "config", "user.name", "Agenda Test");
  git(rootDir, "config", "user.email", "agenda@example.invalid");
  git(rootDir, "commit", "--allow-empty", "-qm", "base");
  writeFileSync(path.join(rootDir, "README.md"), "# Agenda fixture delivery\n");
  git(rootDir, "add", "README.md");
  git(rootDir, "commit", "-qm", "fixture delivery");
  git(rootDir, "tag", "fixture-delivery");
}
function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}
function commitTaskDelivery(rootDir: string, taskId: string): string {
  const worktree = path.join(rootDir, ".worktrees", taskId);
  writeFileSync(path.join(worktree, "README.md"), `# ${taskId} delivery\n`);
  git(worktree, "add", "README.md");
  git(worktree, "commit", "-qm", "test: task delivery");
  return git(worktree, "rev-parse", "HEAD");
}
